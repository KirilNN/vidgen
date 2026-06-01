# services/worker/ai-cpu — production Dockerfile (T-021, extended T-041).
#
# See services/worker/Dockerfile.base for the shared base image
# rationale and the layer-caching contract.
#
# T-041 builds whisper.cpp from source so the AI-CPU pool can host
# the `runWhisper` activity (services/worker/ai-cpu/activities/whisper.ts).
# We compile from a pinned upstream tag rather than pulling a Debian
# package because:
#   - whisper.cpp moves fast and there is no apt package; the
#     project ships only source + the model files on HuggingFace.
#   - Compiling against the local libc gives us a binary that's
#     ~3× faster than the prebuilt static binary on modern x86_64
#     (uses native AVX/AVX2 + OpenBLAS at build time).
#   - Source build is the contract documented by upstream
#     (https://github.com/ggerganov/whisper.cpp); no third-party
#     mirror to trust.
#
# The build pulls `~250 MB` of build deps (cmake + g++ + libopenblas-dev)
# in the build stage, compiles whisper-cli, and copies just the
# binary + the OpenBLAS runtime lib into the final stage — keeping
# the runtime image ~5 MB heavier than the base.
#
# Model files are NOT baked into the image (a small model alone is
# ~466 MB). The runWhisper activity downloads them on first use
# into the `/models/whisper` cache volume mounted by docker-compose
# (`models:` named volume). See services/worker/ai-cpu/activities/whisper.ts
# for the cache layout + hash-verification scheme.

ARG WHISPER_CPP_TAG=v1.7.5

# ---- builder: clone + cmake build whisper.cpp -----------------------
# Kept as a throw-away stage so the 250 MB of build deps never end
# up in the runtime image.
FROM debian:bookworm-slim AS whisper-builder
ARG WHISPER_CPP_TAG
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential cmake git ca-certificates libopenblas-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git clone --depth=1 --branch "${WHISPER_CPP_TAG}" \
        https://github.com/ggerganov/whisper.cpp.git . \
    && cmake -B build \
        -DCMAKE_BUILD_TYPE=Release \
        -DGGML_OPENBLAS=ON \
        -DWHISPER_BUILD_TESTS=OFF \
        -DWHISPER_BUILD_EXAMPLES=ON \
    && cmake --build build --config Release --target whisper-cli -j

# ---- runtime: base image + whisper binary + libopenblas -------------
FROM vidgen/worker-base:dev AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates libopenblas0 libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /models/whisper
COPY --from=whisper-builder /src/build/bin/whisper-cli /usr/local/bin/whisper
# Default model cache directory; overridable via WHISPER_MODELS_DIR.
ENV WHISPER_MODELS_DIR=/models/whisper \
    WHISPER_BIN=whisper \
    WHISPER_DEFAULT_MODEL=ggml-small
WORKDIR /workspace/services/worker
CMD ["pnpm", "start:ai-cpu"]
