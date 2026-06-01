# services/worker/ai-cpu

AI-CPU worker pool — Whisper.cpp, Piper, Argos, RemBG, LaMa-CPU.
Capabilities: `asr`, `whisper-cpu`, `piper`, `argos`, `rembg`, `lama-cpu`.
Task queue: `ai-cpu`. Profile: `ai-cpu`.

See [`services/worker/README.md`](../README.md) for the pool-agnostic
boot + capability-advertising contract (T-021).

## Activities

### `runWhisper` (T-041)

Wraps [whisper.cpp](https://github.com/ggerganov/whisper.cpp) to
produce word-timestamped transcripts from a 16 kHz mono WAV stored
in MinIO (typically the `audio.wav` rendition emitted by the media
pool's `extractAudio` activity, T-032).

Input:

```ts
{
  workspace_id: string;          // arch §11 — required on every activity
  audio_uri: string;             // s3://media-derived/{ws}/{asset}/audio.wav
  asset_id?: string | null;      // passed through for observability
  language?: string | null;      // BCP-47 code (e.g. "en") or null = auto-detect
  quality?: 'draft' | 'standard' | 'max' | null;  // → ggml-tiny / base / small
  model?: string | null;         // explicit override; wins over `quality`
  threads?: number | null;       // CPU thread count (default WHISPER_THREADS=4)
}
```

Output (consumed by T-040 to persist into `transcripts`):

```ts
{
  workspace_id, asset_id, model, model_sha256, language, duration_ms,
  segments: [
    { start_ms, end_ms, text, confidence, words: [{start_ms, end_ms, text}] }
  ]
}
```

#### Model cache

Models download to `WHISPER_MODELS_DIR` (default `/models/whisper`,
backed by the `models` named volume in `infra/compose/docker-compose.yml`)
on first use:

```
/models/whisper/
  ggml-small.bin       # model weights
  ggml-small.sha256    # sidecar with the hex hash computed at download
```

On every subsequent call the activity hashes the local file and
compares against the sidecar — matches reuse the cache; mismatches
trigger a re-download (corruption, partial write across a crash,
upstream replaced the file). The cache key is the SHA-256, which
satisfies the "model cached after first run, keyed by hash" criterion
of T-041.

Air-gapped environments can override the download URL per model via
`WHISPER_MODEL_URL_<NAME>` (e.g. `WHISPER_MODEL_URL_GGML_SMALL=
https://mirror.internal/whisper/ggml-small.bin`).

#### Smoke

Once the container is up (`docker compose --profile ai-cpu up
worker-ai-cpu -d`), trigger the activity from a one-shot script via
Temporal. There is no standalone smoke binary at T-041; the
end-to-end smoke lands in T-040 alongside the workflow that calls
this activity and persists the result. Unit tests in
`services/worker/__tests__/whisper.activity.test.ts` cover the
parser, cache, and binary-stub paths without touching the network.
