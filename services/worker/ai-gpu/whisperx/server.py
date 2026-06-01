"""WhisperX HTTP service for the ai-gpu pool (T-042).

This is a small FastAPI process that the TS `runWhisper` activity
(in ``services/worker/ai-gpu/activities/whisper.ts``) calls over HTTP
to produce a diarised, word-aligned transcript using `faster-whisper`
+ `whisperx.align` + (optionally) `pyannote.audio`.

It runs as its own container in the ``ai-gpu`` compose profile so
the Node worker doesn't have to pin Python / CUDA / pyannote system
dependencies. The interface is intentionally tiny:

    GET  /healthz
    POST /transcribe
        Content-Type: multipart/form-data
        fields:
          audio:    binary file (the audio bytes)
          language: optional BCP-47 code (omit for auto-detect)
          model:    optional model override
          diarize:  optional "true"/"false" (default "true")
        200:  {model: str, model_sha256: str,
               language: str, duration_ms: int,
               segments: [{start_ms, end_ms, text,
                           confidence, speaker?, words: [...]}]}

The wire shape matches the relevant slice of the TS adapter's
``RunWhisperResult`` so the adapter is a pure pass-through.

Architecture refs (docs/architecture.md):
  - §3.2 F2.4 — WhisperX is the upgrade path on GPU.
  - §3.2 F2.4 — pyannote-audio handles diarisation.
  - §6.2     — ai-gpu pool capability.
  - §11      — workspace_id is enforced by the *workflow*; this
               service is workspace-agnostic (it gets a URL and
               returns a transcript).

Notes on graceful degradation:
  - If ``HUGGINGFACE_TOKEN`` is unset, diarisation is silently
    skipped (segments still come back, ``speaker`` is ``None``).
    This keeps the $0-default principle: the GPU path works even
    without the Hugging Face license-acceptance flow for pyannote.
  - If ``WHISPERX_DEVICE`` is set to ``cpu``, the service still
    runs (just slowly). Useful for CI / smoke tests.
"""

from __future__ import annotations

import hashlib
import logging
import os
import tempfile
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

logger = logging.getLogger("whisperx-server")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "info").upper())

# --- env -----------------------------------------------------------------

WHISPERX_MODEL = os.environ.get("WHISPERX_MODEL", "large-v3")
WHISPERX_DEVICE = os.environ.get("WHISPERX_DEVICE", "cuda")
WHISPERX_COMPUTE_TYPE = os.environ.get("WHISPERX_COMPUTE_TYPE", "float16")
WHISPERX_MODELS_DIR = os.environ.get("WHISPERX_MODELS_DIR", "/models/whisperx")
HUGGINGFACE_TOKEN = os.environ.get("HUGGINGFACE_TOKEN", "").strip() or None

# Lazy-loaded singletons so module import in tests doesn't pull torch.
_asr_model = None
_align_models: dict[str, tuple[object, dict]] = {}
_diarize_model = None


def _load_asr():
    global _asr_model
    if _asr_model is None:
        # Imports inside the function so unit tests can import this
        # module without faster-whisper installed.
        import whisperx

        logger.info(
            "loading whisperx asr model=%s device=%s compute=%s",
            WHISPERX_MODEL, WHISPERX_DEVICE, WHISPERX_COMPUTE_TYPE,
        )
        _asr_model = whisperx.load_model(
            WHISPERX_MODEL,
            device=WHISPERX_DEVICE,
            compute_type=WHISPERX_COMPUTE_TYPE,
            download_root=WHISPERX_MODELS_DIR,
        )
    return _asr_model


def _load_align(language: str):
    if language not in _align_models:
        import whisperx

        logger.info("loading whisperx align model for language=%s", language)
        model, metadata = whisperx.load_align_model(
            language_code=language, device=WHISPERX_DEVICE,
        )
        _align_models[language] = (model, metadata)
    return _align_models[language]


def _load_diarize():
    global _diarize_model
    if _diarize_model is None:
        if HUGGINGFACE_TOKEN is None:
            logger.info("HUGGINGFACE_TOKEN not set; diarisation disabled")
            return None
        import whisperx

        logger.info("loading pyannote diarisation pipeline")
        _diarize_model = whisperx.DiarizationPipeline(
            use_auth_token=HUGGINGFACE_TOKEN, device=WHISPERX_DEVICE,
        )
    return _diarize_model


# --- model identity (so the API's UNIQUE(asset_id, model) idempotency
# key matches across runs of the same backend) -----------------------------


def _model_identity_sha() -> str:
    """Stable, deterministic identifier for the current model config.

    Whisperx doesn't ship a per-weights SHA we can read at load time, so
    we synthesise one from the (model, compute_type, device-family) tuple.
    This is what the Postgres ``transcripts.model_sha256`` column carries,
    and it's enough to satisfy T-040's idempotency contract: same
    backend + same config → same hash → dedup."""
    payload = f"whisperx|{WHISPERX_MODEL}|{WHISPERX_COMPUTE_TYPE}".encode()
    return hashlib.sha256(payload).hexdigest()


# --- request / response shapes (mirror the TS adapter contract) ----------
#
# The request comes in as `multipart/form-data` (file upload + form
# fields), not JSON, so there's no request Pydantic model here — see
# the @app.post("/transcribe") signature below.


class Word(BaseModel):
    start_ms: int
    end_ms: int
    text: str


class Segment(BaseModel):
    start_ms: int
    end_ms: int
    text: str
    confidence: Optional[float] = None
    speaker: Optional[str] = None
    words: list[Word]


class TranscribeResponse(BaseModel):
    model: str
    model_sha256: str
    language: str
    duration_ms: int
    segments: list[Segment]


# --- app -----------------------------------------------------------------


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Eagerly warm the ASR model in non-test environments so the first
    # request doesn't pay the load-time tax.
    if os.environ.get("WHISPERX_EAGER_LOAD", "false").lower() == "true":
        _load_asr()
    yield


app = FastAPI(title="WhisperX worker", lifespan=lifespan)


@app.get("/healthz")
async def healthz() -> dict[str, object]:
    return {
        "ok": True,
        "model": WHISPERX_MODEL,
        "device": WHISPERX_DEVICE,
        "diarisation": HUGGINGFACE_TOKEN is not None,
    }


def _seconds_to_ms(s: float | int | None) -> int:
    if s is None:
        return 0
    return int(round(float(s) * 1000.0))


async def _spool_upload(upload: UploadFile) -> str:
    """Stream the uploaded audio to a temp file and return the path."""
    fd, path = tempfile.mkstemp(
        suffix=os.path.splitext(upload.filename or "audio.wav")[1] or ".wav",
        dir=os.environ.get("WHISPERX_SCRATCH", "/tmp"),
    )
    os.close(fd)
    with open(path, "wb") as fp:
        while True:
            chunk = await upload.read(64 * 1024)
            if not chunk:
                break
            fp.write(chunk)
    return path


def _transcribe_sync(audio_path: str, language: Optional[str], do_diarize: bool):
    """Pure-Python WhisperX pipeline. Runs in the request thread."""
    import whisperx

    asr = _load_asr()
    audio = whisperx.load_audio(audio_path)

    asr_result = asr.transcribe(
        audio,
        language=language,
        batch_size=int(os.environ.get("WHISPERX_BATCH_SIZE", "16")),
    )
    detected_language = asr_result.get("language", language or "en")

    align_model, align_meta = _load_align(detected_language)
    aligned = whisperx.align(
        asr_result["segments"],
        align_model,
        align_meta,
        audio,
        WHISPERX_DEVICE,
        return_char_alignments=False,
    )

    if do_diarize:
        diar = _load_diarize()
        if diar is not None:
            diar_segments = diar(audio)
            aligned = whisperx.assign_word_speakers(diar_segments, aligned)

    return detected_language, aligned


def _shape(aligned: dict) -> tuple[list[Segment], int]:
    out: list[Segment] = []
    max_end_ms = 0
    for seg in aligned.get("segments", []):
        seg_start = _seconds_to_ms(seg.get("start"))
        seg_end = _seconds_to_ms(seg.get("end"))
        max_end_ms = max(max_end_ms, seg_end)

        words: list[Word] = []
        speaker_acc: Optional[str] = seg.get("speaker")
        for w in seg.get("words", []) or []:
            w_start = _seconds_to_ms(w.get("start"))
            w_end = _seconds_to_ms(w.get("end"))
            if w_end < w_start:
                w_end = w_start
            words.append(Word(start_ms=w_start, end_ms=w_end, text=str(w.get("word", "")).strip()))
            if speaker_acc is None and w.get("speaker"):
                speaker_acc = w.get("speaker")

        # Confidence: whisperx exposes ``avg_logprob`` (log-prob). Map to
        # a 0..1 pseudo-probability via exp(); clamp.
        avg_logprob = seg.get("avg_logprob")
        confidence: Optional[float] = None
        if isinstance(avg_logprob, (int, float)):
            try:
                import math

                confidence = max(0.0, min(1.0, math.exp(float(avg_logprob))))
            except Exception:
                confidence = None

        if seg_end < seg_start:
            seg_end = seg_start

        out.append(
            Segment(
                start_ms=seg_start,
                end_ms=seg_end,
                text=str(seg.get("text", "")).strip(),
                confidence=confidence,
                speaker=speaker_acc,
                words=words,
            )
        )
    return out, max_end_ms


@app.post("/transcribe", response_model=TranscribeResponse)
async def transcribe(
    audio: UploadFile = File(..., description="Audio file (any ffmpeg-decodable format)."),
    language: Optional[str] = Form(None),
    model: Optional[str] = Form(None),
    diarize: bool = Form(True),
) -> TranscribeResponse:
    if audio.filename is None and audio.content_type is None:
        raise HTTPException(status_code=400, detail="audio file is required")

    # Allow per-request model override for re-transcriptions.
    if model:
        global WHISPERX_MODEL
        if model != WHISPERX_MODEL:
            logger.info("model override requested: %s (was %s)", model, WHISPERX_MODEL)
            # Reset the cached ASR model so the new one loads next call.
            global _asr_model
            _asr_model = None
            WHISPERX_MODEL = model

    audio_path = await _spool_upload(audio)
    try:
        detected_lang, aligned = _transcribe_sync(
            audio_path, language, do_diarize=diarize and HUGGINGFACE_TOKEN is not None,
        )
    finally:
        try:
            os.remove(audio_path)
        except OSError:
            pass

    segments, max_end_ms = _shape(aligned)

    return TranscribeResponse(
        model=f"whisperx/{WHISPERX_MODEL}",
        model_sha256=_model_identity_sha(),
        language=detected_lang,
        duration_ms=max_end_ms,
        segments=segments,
    )


# Entrypoint kept simple so the Dockerfile can `CMD ["python", "-m",
# "whisperx_server"]` after a `pip install -e .` or `cp` to the path.
if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host="0.0.0.0",
        port=int(os.environ.get("WHISPERX_PORT", "8000")),
        log_level=os.environ.get("LOG_LEVEL", "info").lower(),
    )
