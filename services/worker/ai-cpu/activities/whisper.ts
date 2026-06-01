/**
 * services/worker/ai-cpu/activities/whisper — Whisper.cpp CPU ASR
 * activity (T-041).
 *
 * Wraps the whisper.cpp `whisper-cli` binary (installed in the ai-cpu
 * worker image at /usr/local/bin/whisper; see
 * services/worker/ai-cpu/Dockerfile) so a downstream workflow can
 * call `runWhisper({audio_uri, language, quality})` and receive a
 * word-timestamped transcript ready to be persisted (T-040) and
 * surfaced as source moments in clip selection (E2).
 *
 * Two responsibilities:
 *
 *   1. **Model cache, keyed by hash.** On first use we fetch the
 *      ggml model from HuggingFace into `WHISPER_MODELS_DIR`
 *      (default `/models/whisper`), compute its SHA-256, and write a
 *      sidecar `<model>.sha256` next to the `.bin`. Subsequent calls
 *      verify the sidecar against the file hash and reuse it — so
 *      "cached after first run" is provable, not assumed (acceptance
 *      criterion #2 of T-041). A mismatch (corrupted download, model
 *      replaced upstream) triggers a re-download.
 *
 *   2. **Whisper.cpp invocation + word-level reconstruction.** We
 *      invoke whisper.cpp with `--output-json-full`, which emits one
 *      JSON file per run containing per-token offsets. Whisper
 *      tokens are sub-word BPE pieces (` Hel`, `lo`, `.`); a "word"
 *      in human terms is a run of tokens starting at a leading-space
 *      token. We reconstruct word boundaries by walking the token
 *      list and grouping non-leading-space continuations into the
 *      current word. Special tokens (`[_BEG_]`, `[_TT_400]`, …) are
 *      filtered out. This yields the per-word `{start_ms, end_ms,
 *      text}` triples T-040 needs to write into the `transcripts`
 *      table.
 *
 * NOT in scope for T-041:
 *   - Persisting the transcript to Postgres (T-040).
 *   - Publishing a `transcript.completed` NATS event (T-040).
 *   - Diarisation (a later AI-GPU ticket).
 *
 * Architecture refs:
 *   - §3.2 — Whisper.cpp is the default Transcriber adapter; runs on
 *            the ai-cpu pool to keep $0 default.
 *   - §6.2 — `asr` is a capability of the ai-cpu task queue.
 *   - §7.2 — Transcriber port returns segments + word timestamps.
 *   - §7.3 — quality presets (draft/standard/max) → model size
 *            mapping (tiny/base/small).
 *   - §11  — workspace_id required on every activity input + every
 *            downstream identifier.
 *
 * Idempotency: this activity is a pure function from
 * (audio_uri, model, language) to result — same inputs yield the
 * same transcript. Temporal retries are safe.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
import {
  createStorageClientFromEnv,
  parseS3Uri,
  type StorageClient,
} from "../../shared/storage.js";

// ---- module-local injection points (tests) -------------------------------

let storage: StorageClient | undefined;
let whisperBin = process.env["WHISPER_BIN"] ?? "whisper";
let modelDownloader: ModelDownloader | undefined;

/** Downloads `url` to `destPath`. Replaceable for tests. */
export type ModelDownloader = (url: string, destPath: string) => Promise<void>;

/** @internal */
export function __setStorageClientForTests(client: StorageClient | undefined): void {
  storage = client;
}
/** @internal */
export function __setWhisperBinForTests(bin: string): void {
  whisperBin = bin;
}
/** @internal */
export function __setModelDownloaderForTests(downloader: ModelDownloader | undefined): void {
  modelDownloader = downloader;
}

function getStorage(): StorageClient {
  if (!storage) storage = createStorageClientFromEnv();
  return storage;
}

// ---- model registry -------------------------------------------------------

/**
 * Canonical whisper.cpp ggml model files published by the upstream
 * project on HuggingFace. The URL is the only stable identifier;
 * SHA-256 is computed at download time and persisted next to the
 * `.bin` so cache hits can verify the file is uncorrupted without
 * trusting the cache filesystem.
 *
 * Operators in air-gapped environments can point at an internal
 * mirror by setting `WHISPER_MODEL_URL_<NAME>` (uppercased, hyphens
 * → underscores) — e.g. `WHISPER_MODEL_URL_GGML_SMALL`.
 */
const WHISPER_MODELS = {
  "ggml-tiny": {
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin",
    approx_mb: 75,
  },
  "ggml-base": {
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
    approx_mb: 142,
  },
  "ggml-small": {
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
    approx_mb: 466,
  },
} as const satisfies Record<string, { url: string; approx_mb: number }>;

export type WhisperModelName = keyof typeof WHISPER_MODELS;

export const KNOWN_WHISPER_MODELS = Object.freeze(
  Object.keys(WHISPER_MODELS) as WhisperModelName[],
);

/**
 * Quality preset → model name mapping (arch §7.3). The default
 * quality (when callers omit it) is `standard`; the default model
 * resolves to `ggml-small` per the T-041 ticket text ("default
 * model: ggml-small").
 */
const QUALITY_TO_MODEL: Readonly<Record<QualityPreset, WhisperModelName>> = Object.freeze({
  draft: "ggml-tiny",
  standard: "ggml-base",
  max: "ggml-small",
});

export type QualityPreset = "draft" | "standard" | "max";

function resolveModelName(
  explicit: string | null | undefined,
  quality: QualityPreset | null | undefined,
): WhisperModelName {
  if (explicit) {
    if (!(explicit in WHISPER_MODELS)) {
      throw new Error(
        `[worker/ai-cpu/runWhisper] unknown model "${explicit}"; ` +
          `known: ${KNOWN_WHISPER_MODELS.join(", ")}`,
      );
    }
    return explicit as WhisperModelName;
  }
  if (quality) return QUALITY_TO_MODEL[quality];
  return (process.env["WHISPER_DEFAULT_MODEL"] as WhisperModelName) || "ggml-small";
}

function modelUrl(name: WhisperModelName): string {
  const envKey = `WHISPER_MODEL_URL_${name.toUpperCase().replace(/-/g, "_")}`;
  return process.env[envKey] || WHISPER_MODELS[name].url;
}

function modelsDir(): string {
  return process.env["WHISPER_MODELS_DIR"] || "/models/whisper";
}

// ---- model cache ----------------------------------------------------------

interface CachedModel {
  path: string;
  sha256: string;
}

/** Per-process singleflight to coalesce concurrent ensureModel calls. */
const inflight = new Map<WhisperModelName, Promise<CachedModel>>();

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(
    createReadStream(path),
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        cb();
      },
    }),
  );
  return hash.digest("hex");
}

const defaultDownloader: ModelDownloader = async (url, destPath) => {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(
      `[worker/ai-cpu/runWhisper] model download failed (${response.status}) from ${url}`,
    );
  }
  // Node's `fetch` returns a Web ReadableStream; pipeline accepts it
  // via the (typed-as-any) async-iterable contract.
  await pipeline(response.body as unknown as NodeJS.ReadableStream, createWriteStream(destPath));
};

/**
 * Resolve, download (if needed), and verify a whisper model.
 * Cache layout under `WHISPER_MODELS_DIR`:
 *
 *   {dir}/{model}.bin       — the model
 *   {dir}/{model}.sha256    — sidecar with the hex hash computed at
 *                              download time
 *
 * On call:
 *   1. If both files exist, hash the `.bin` and compare to the
 *      sidecar. If they match, return the cached entry — no I/O
 *      besides the local hash. (Hashing 466 MB on a modern CPU is
 *      ~0.5 s; cheap relative to the rest of the activity.)
 *   2. Otherwise (missing or mismatched), download atomically:
 *      stream to `{model}.bin.tmp-<rand>`, hash on the fly, rename
 *      into place, then write the sidecar.
 */
export async function ensureModel(name: WhisperModelName): Promise<CachedModel> {
  const existing = inflight.get(name);
  if (existing) return existing;

  const promise = (async (): Promise<CachedModel> => {
    const dir = modelsDir();
    await mkdir(dir, { recursive: true });
    const binPath = join(dir, `${name}.bin`);
    const shaPath = join(dir, `${name}.sha256`);

    if ((await fileExists(binPath)) && (await fileExists(shaPath))) {
      const expected = (await readFile(shaPath, "utf8")).trim();
      const actual = await sha256File(binPath);
      if (expected && expected === actual) {
        return { path: binPath, sha256: actual };
      }
      // Cache poisoned (file changed under us or partial write
      // persisted across a crash). Fall through to re-download.
    }

    const downloader = modelDownloader ?? defaultDownloader;
    const url = modelUrl(name);
    const tmpPath = `${binPath}.tmp-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    try {
      await downloader(url, tmpPath);
      const sha = await sha256File(tmpPath);
      await rename(tmpPath, binPath);
      await writeFile(shaPath, `${sha}\n`, "utf8");
      return { path: binPath, sha256: sha };
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  })();

  inflight.set(name, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(name);
  }
}

// ---- whisper.cpp invocation ----------------------------------------------

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

async function runProcess(bin: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => reject(err));
    child.once("close", (code) => resolve({ stdout, stderr, code: code ?? -1 }));
  });
}

function assertOk(label: string, result: RunResult): void {
  if (result.code === 0) return;
  const tail = result.stderr.split("\n").slice(-20).join("\n");
  throw new Error(`${label} exited ${result.code}: ${tail}`);
}

async function withScratchDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "vidgen-whisper-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---- JSON-full parsing ----------------------------------------------------

interface WhisperJsonOffsets {
  from?: number;
  to?: number;
}

interface WhisperJsonToken {
  text?: string;
  offsets?: WhisperJsonOffsets;
  p?: number;
  id?: number;
}

interface WhisperJsonSegment {
  offsets?: WhisperJsonOffsets;
  text?: string;
  tokens?: WhisperJsonToken[];
}

interface WhisperJsonRoot {
  result?: { language?: string };
  transcription?: WhisperJsonSegment[];
}

/** Special tokens emitted by whisper (`[_BEG_]`, `[_TT_400]`, …). */
function isSpecialToken(text: string): boolean {
  return /^\[_[A-Z0-9_]+\]$/.test(text.trim());
}

/**
 * Walk a segment's token list, regrouping sub-word tokens into
 * whole-word triples. Whisper's BPE tokenizer marks word boundaries
 * with a leading space — every token whose text starts with " " (or
 * the first non-special token in the segment) opens a new word.
 *
 * Edge cases:
 *   - Punctuation-only tokens (`.`, `,`, `?`) usually have no
 *     leading space — they attach to the previous word (matches
 *     human reading: `Hello,` is one chunk).
 *   - Special tokens are filtered before grouping.
 *   - A token with no offsets is silently dropped (defensive — the
 *     binary should always emit them).
 */
export function tokensToWords(tokens: WhisperJsonToken[] | undefined): WhisperWord[] {
  if (!tokens || tokens.length === 0) return [];
  const words: WhisperWord[] = [];
  let current: { start_ms: number; end_ms: number; parts: string[] } | null = null;

  for (const tok of tokens) {
    const rawText = tok.text ?? "";
    if (!rawText) continue;
    if (isSpecialToken(rawText)) continue;
    const from = tok.offsets?.from;
    const to = tok.offsets?.to;
    if (typeof from !== "number" || typeof to !== "number") continue;

    if (rawText.startsWith(" ") || current === null) {
      if (current) {
        words.push({
          start_ms: current.start_ms,
          end_ms: current.end_ms,
          text: current.parts.join(""),
        });
      }
      current = {
        start_ms: from,
        end_ms: to,
        parts: [rawText.replace(/^ /, "")],
      };
    } else {
      // Continuation token (no leading space) — extend the current
      // word's end and append text verbatim.
      current.end_ms = to;
      current.parts.push(rawText);
    }
  }
  if (current) {
    words.push({
      start_ms: current.start_ms,
      end_ms: current.end_ms,
      text: current.parts.join(""),
    });
  }
  return words.filter((w) => w.text.length > 0);
}

/**
 * Average per-token probability. We use the geometric-mean-style
 * average over the per-token `p` values whisper emits (range 0–1).
 * Returns `null` when no token carried a probability — older
 * builds didn't emit `p`.
 */
function segmentConfidence(tokens: WhisperJsonToken[] | undefined): number | null {
  if (!tokens || tokens.length === 0) return null;
  let sum = 0;
  let count = 0;
  for (const tok of tokens) {
    if (typeof tok.p === "number" && Number.isFinite(tok.p)) {
      sum += tok.p;
      count += 1;
    }
  }
  if (count === 0) return null;
  return sum / count;
}

/** Parses whisper.cpp `--output-json-full` output. */
export function parseWhisperJson(raw: string): {
  language: string;
  duration_ms: number;
  segments: WhisperSegment[];
} {
  let parsed: WhisperJsonRoot;
  try {
    parsed = JSON.parse(raw) as WhisperJsonRoot;
  } catch (err) {
    throw new Error(
      `[worker/ai-cpu/runWhisper] failed to parse whisper JSON: ${(err as Error).message}`,
    );
  }
  const language = parsed.result?.language ?? "unknown";
  const transcription = parsed.transcription ?? [];
  const segments: WhisperSegment[] = [];
  let duration = 0;
  for (const seg of transcription) {
    const startMs = seg.offsets?.from ?? 0;
    const endMs = seg.offsets?.to ?? startMs;
    const text = (seg.text ?? "").trim();
    if (endMs > duration) duration = endMs;
    segments.push({
      start_ms: startMs,
      end_ms: endMs,
      text,
      confidence: segmentConfidence(seg.tokens),
      words: tokensToWords(seg.tokens),
    });
  }
  return { language, duration_ms: duration, segments };
}

// ---- public activity surface ---------------------------------------------

export interface WhisperWord {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface WhisperSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  /** Mean per-token probability (0–1) or null when the binary
   *  didn't emit `p` values. */
  confidence: number | null;
  /** Speaker label from diarisation. Always `null` on the CPU
   *  (whisper.cpp) path — whisper.cpp doesn't diarise. The field
   *  is declared here so the workflow can read it uniformly and
   *  T-042's WhisperX adapter (ai-gpu) can populate it. */
  speaker?: string | null;
  words: WhisperWord[];
}

export interface RunWhisperInput {
  workspace_id: string;
  /** Optional — passed through to the result for observability. */
  asset_id?: string | null;
  /** Audio object URI; should be a 16 kHz mono PCM/WAV (the
   *  `extractAudio` activity from T-032 produces exactly this). */
  audio_uri: string;
  /** BCP-47 language code (`en`, `de`, …) or null/undefined to
   *  auto-detect. */
  language?: string | null;
  /** Quality preset → model size mapping; ignored when `model` is
   *  set explicitly. */
  quality?: QualityPreset | null;
  /** Explicit model override (e.g. `ggml-small`). Takes precedence
   *  over `quality`. */
  model?: string | null;
  /** CPU thread count for whisper.cpp (`-t`). Defaults to
   *  WHISPER_THREADS env or 4. */
  threads?: number | null;
}

export interface RunWhisperResult {
  workspace_id: string;
  asset_id: string | null;
  /** `whisper.cpp/<model>` — useful for the transcripts.model column. */
  model: string;
  /** SHA-256 of the model file used for this run; lets downstream
   *  callers (T-040) make idempotency decisions on model identity. */
  model_sha256: string;
  /** Detected (or supplied) language code. */
  language: string;
  /** Total transcript duration in ms (max segment end). */
  duration_ms: number;
  segments: WhisperSegment[];
}

export async function runWhisper(input: RunWhisperInput): Promise<RunWhisperResult> {
  if (!input?.workspace_id) {
    throw new Error("[worker/ai-cpu/runWhisper] workspace_id is required");
  }
  if (!input.audio_uri) {
    throw new Error("[worker/ai-cpu/runWhisper] audio_uri is required");
  }
  parseS3Uri(input.audio_uri);

  const modelName = resolveModelName(input.model ?? null, input.quality ?? null);
  const model = await ensureModel(modelName);
  const language = input.language ?? "auto";
  const threads = input.threads ?? Number(process.env["WHISPER_THREADS"] ?? "4");
  if (!Number.isFinite(threads) || threads < 1) {
    throw new Error(`[worker/ai-cpu/runWhisper] invalid threads: ${input.threads}`);
  }

  const client = getStorage();

  return withScratchDir(async (dir) => {
    const audioPath = join(dir, "audio.wav");
    const outBase = join(dir, "transcript");

    const src = await client.getStream(input.audio_uri);
    await pipeline(src, createWriteStream(audioPath));

    const args = [
      "-m",
      model.path,
      "-f",
      audioPath,
      "-of",
      outBase,
      "-ojf",
      "-l",
      language,
      "-t",
      String(threads),
      "-np",
    ];
    const run = await runProcess(whisperBin, args);
    assertOk("whisper", run);

    const jsonPath = `${outBase}.json`;
    // Whisper writes `<of>.json` for --output-json[-full]. Sanity
    // check that the file exists with non-zero size before parsing
    // so we get a clearer error than "Unexpected end of JSON input"
    // if the binary silently changed flag semantics.
    const jsonStat = await stat(jsonPath).catch(() => undefined);
    if (!jsonStat || jsonStat.size === 0) {
      throw new Error(
        `[worker/ai-cpu/runWhisper] whisper produced no JSON at ${jsonPath} ` +
          `(stderr tail: ${run.stderr.split("\n").slice(-5).join(" | ")})`,
      );
    }
    const raw = await readFile(jsonPath, "utf8");
    const parsed = parseWhisperJson(raw);

    return {
      workspace_id: input.workspace_id,
      asset_id: input.asset_id ?? null,
      model: `whisper.cpp/${modelName}`,
      model_sha256: model.sha256,
      language: parsed.language,
      duration_ms: parsed.duration_ms,
      segments: parsed.segments,
    };
  });
}
