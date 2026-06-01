# services/worker/ai-gpu/whisperx — WhisperX HTTP service (T-042)

WhisperX (faster-whisper + word-level alignment + optional pyannote
speaker diarisation) wrapped in a tiny FastAPI process. The TS
`runWhisper` activity in `services/worker/ai-gpu/activities/whisper.ts`
POSTs to this service so the Node worker doesn't have to carry
Python + CUDA + pyannote system dependencies.

## Wire contract

```
POST /transcribe
Content-Type: multipart/form-data
Form fields:
  audio:    binary file       (required; any ffmpeg-decodable container)
  language: "en"               (optional; auto-detect when omitted)
  model:    "large-v3"         (optional override)
  diarize:  "true" | "false"   (default "true"; ignored if HUGGINGFACE_TOKEN unset)

200 OK
{
  "model": "whisperx/large-v3",
  "model_sha256": "sha256(whisperx|large-v3|float16)",
  "language": "en",
  "duration_ms": 30000,
  "segments": [
    {
      "start_ms": 0, "end_ms": 5200,
      "text": "Hello world",
      "confidence": 0.97,
      "speaker": "SPEAKER_00",       // null when diarisation off
      "words": [
        { "start_ms": 0, "end_ms": 480, "text": "Hello" },
        ...
      ]
    },
    ...
  ]
}
```

`segments` matches the slice of `RunWhisperResult` the TS adapter
forwards to `persistTranscript` (light pool, T-040), so the adapter
is a pure pass-through.

The TS adapter (`services/worker/ai-gpu/activities/whisper.ts`)
streams the audio bytes out of MinIO through its already-configured
S3 client and forwards them as `multipart/form-data` here — there's
no S3 credential on the Python side, and no presigned URL plumbing.

## Environment

| Var                     | Default            | Purpose                                                                                                       |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------- |
| `WHISPERX_MODEL`        | `large-v3`         | Which faster-whisper model to load.                                                                           |
| `WHISPERX_DEVICE`       | `cuda`             | `cuda`, `cpu`, or `mps`. CPU fallback for CI.                                                                 |
| `WHISPERX_COMPUTE_TYPE` | `float16`          | `int8`, `float16`, or `float32`.                                                                              |
| `WHISPERX_MODELS_DIR`   | `/models/whisperx` | Shared `models` volume.                                                                                       |
| `WHISPERX_BATCH_SIZE`   | `16`               | Faster-whisper batch size.                                                                                    |
| `WHISPERX_EAGER_LOAD`   | `false`            | When `true`, load the ASR model on boot.                                                                      |
| `HUGGINGFACE_TOKEN`     | _empty_            | Required for pyannote diarisation; empty disables it (the activity still returns segments without `speaker`). |

## Idempotency

We can't read a per-weights SHA out of the faster-whisper artifacts at
load time, so `model_sha256` is `sha256("whisperx|<model>|<compute>")`.
That's enough for T-040's `UNIQUE (asset_id, model)` dedup: the
`model` string is `whisperx/<name>`, distinct from `whisper.cpp/<name>`,
so both backends can coexist on the same asset.

## Local dev

```sh
docker compose -f infra/compose/docker-compose.yml --profile ai-gpu up whisperx
curl -fsS http://localhost:8000/healthz
```

For a real GPU run, add `-f infra/compose/compose.gpu.override.yml`.
Without a GPU, set `WHISPERX_DEVICE=cpu` and `WHISPERX_COMPUTE_TYPE=int8`.
