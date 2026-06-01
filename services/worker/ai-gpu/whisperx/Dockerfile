# services/worker/ai-gpu/whisperx — WhisperX HTTP service (T-042).
#
# A small Python container that exposes WhisperX (faster-whisper +
# pyannote diarisation + word-level alignment) over HTTP for the TS
# `runWhisper` activity in the ai-gpu pool. See server.py for the
# wire contract.
#
# Why a separate container?
#   - Keeps Python / CUDA / pyannote system deps out of the Node
#     worker image (which would otherwise need both stacks).
#   - Lets us swap the inference backend later (e.g. Groq distil-whisper)
#     by replacing this container, with no changes to the TS adapter.
#
# Image strategy:
#   - CPU-only torch is the default so the image builds without a
#     CUDA runtime present on the host. The compose.gpu.override.yml
#     lane (T-003) attaches the GPU device at runtime; WhisperX
#     auto-detects via `WHISPERX_DEVICE` (defaults to `cuda` in
#     compose, with a `cpu` fallback for CI / smoke).
#   - Models cache to /models/whisperx, mounted from the shared
#     `models` named volume — the same volume the ai-cpu pool's
#     whisper.cpp uses, so workspaces share download bandwidth.
#
# Architecture refs:
#   - §3.2 F2.4 — WhisperX is the GPU upgrade path for ASR.
#   - §6.2     — ai-gpu pool capability.
FROM python:3.11-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    WHISPERX_MODELS_DIR=/models/whisperx \
    WHISPERX_DEVICE=cuda \
    WHISPERX_COMPUTE_TYPE=float16 \
    WHISPERX_MODEL=large-v3 \
    WHISPERX_PORT=8000

# ffmpeg is required by whisperx to decode arbitrary inputs into the
# 16 kHz mono float32 array `whisperx.load_audio` expects.
# libsndfile1 is needed by soundfile (a transitive of faster-whisper).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Python deps in a single layer so the image is small and
# pip resolves once.
#   - torch CPU wheel via the official index — keeps the image
#     bootable without CUDA on the host. The compose override or a
#     downstream image can `pip install --index-url` a CUDA wheel
#     to upgrade in place.
#   - whisperx pulls faster-whisper + pyannote + librosa.
#   - fastapi + uvicorn host the HTTP surface.
RUN pip install --extra-index-url https://download.pytorch.org/whl/cpu \
        torch==2.4.1 torchaudio==2.4.1 \
    && pip install \
        "whisperx==3.1.5" \
        "fastapi==0.115.0" \
        "uvicorn[standard]==0.31.0" \
        "python-multipart==0.0.12"

COPY services/worker/ai-gpu/whisperx/server.py /app/server.py

# Health-check uses the same /healthz endpoint the TS adapter could
# eventually probe via `describeTaskQueue` heuristics. Kept HTTP so
# docker can introspect it without a Python shim.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://localhost:8000/healthz', timeout=3).status == 200 else 1)"

EXPOSE 8000

CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
