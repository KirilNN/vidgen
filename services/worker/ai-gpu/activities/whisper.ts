/**
 * services/worker/ai-gpu/activities/whisper — WhisperX GPU ASR
 * activity (T-042).
 *
 * Drop-in alternative to the ai-cpu `runWhisper` (T-041) that the
 * `TranscribeAssetWorkflow` selects when the caller requests
 * `quality: 'max'`. The actual model runs inside the sibling
 * `whisperx` Python container (see ../whisperx/server.py) so this
 * Node activity only has to:
 *
 *   1. Stream the audio rendition out of MinIO (same `StorageClient`
 *      the ai-cpu activity uses; T-040's `loadAudio` provides the
 *      `s3://media-derived/...` URI).
 *   2. Forward the bytes to the WhisperX service as a single
 *      `multipart/form-data` POST.
 *   3. Translate the JSON response into the same `RunWhisperResult`
 *      shape `persistTranscript` (light pool) already knows how to
 *      consume.
 *
 * Why mirror the ai-cpu shape instead of inventing a new one?
 *   - The light pool's `persistTranscript` activity is intentionally
 *     backend-agnostic — both whisper.cpp and WhisperX feed into it
 *     unchanged.
 *   - The Postgres `transcripts.model` column is the dedup key
 *     (UNIQUE on `(asset_id, model)` per migration 0003). CPU runs
 *     write `whisper.cpp/<name>`; GPU runs write `whisperx/<name>`,
 *     so the two backends can coexist on the same asset.
 *
 * Diarisation: WhisperX runs pyannote-audio inside the Python
 * container *when* `HUGGINGFACE_TOKEN` is set. The segment's
 * `speaker` field comes back populated (e.g. `SPEAKER_00`) and the
 * workflow propagates it into `transcript_segments.speaker`. When
 * the token isn't set, the field is `null` and the rest of the
 * pipeline behaves identically to the CPU path — which is the
 * graceful-degradation contract from the spec (T-042 README).
 *
 * Architecture refs:
 *   - §3.2 F2.4 — WhisperX is the GPU upgrade for ASR.
 *   - §6.2     — ai-gpu pool capability.
 *   - §11      — `workspace_id` required on every activity input.
 *
 * Idempotency: same audio + same model + same config → same
 * transcript bytes from WhisperX. Temporal retries are safe.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomBytes } from "node:crypto";
import { URL } from "node:url";
import type { Readable } from "node:stream";
import {
  createStorageClientFromEnv,
  parseS3Uri,
  type StorageClient,
} from "../../shared/storage.js";

// --- module-local injection points (tests) -------------------------------

let storage: StorageClient | undefined;
let httpClient: WhisperxHttpClient | undefined;

/** @internal */
export function __setStorageClientForTests(client: StorageClient | undefined): void {
  storage = client;
}

/** @internal */
export function __setHttpClientForTests(client: WhisperxHttpClient | undefined): void {
  httpClient = client;
}

function getStorage(): StorageClient {
  if (!storage) storage = createStorageClientFromEnv();
  return storage;
}

function getHttpClient(): WhisperxHttpClient {
  if (!httpClient) httpClient = createDefaultHttpClient();
  return httpClient;
}

// --- HTTP client abstraction (so tests can stub without spinning a
// real server) -----------------------------------------------------------

export interface WhisperxHttpRequest {
  url: string;
  audio: Readable;
  audioFilename: string;
  audioContentType: string;
  fields: Record<string, string>;
  /** Total request timeout in ms (covers upload + inference). */
  timeoutMs: number;
}

export interface WhisperxHttpResponse {
  status: number;
  body: string;
}

export type WhisperxHttpClient = (req: WhisperxHttpRequest) => Promise<WhisperxHttpResponse>;

/** Multipart body builder for the WhisperX POST. */
function buildMultipart(
  fields: Record<string, string>,
  fileName: string,
  fileContentType: string,
  fileBody: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = `----vidgen-whisperx-${randomBytes(12).toString("hex")}`;
  const lineEnd = "\r\n";
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}${lineEnd}Content-Disposition: form-data; name="${name}"${lineEnd}${lineEnd}${value}${lineEnd}`,
        "utf8",
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}${lineEnd}` +
        `Content-Disposition: form-data; name="audio"; filename="${fileName}"${lineEnd}` +
        `Content-Type: ${fileContentType}${lineEnd}${lineEnd}`,
      "utf8",
    ),
  );
  parts.push(fileBody);
  parts.push(Buffer.from(`${lineEnd}--${boundary}--${lineEnd}`, "utf8"));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function createDefaultHttpClient(): WhisperxHttpClient {
  return async function defaultClient(req) {
    // We need to buffer the file to compute Content-Length up-front;
    // streamed multipart with `Transfer-Encoding: chunked` works in
    // theory but FastAPI/uvicorn's multipart parser is happier with
    // a fully-known body. Audio renditions are bounded at 16 kHz mono
    // PCM (~2 MB/min) so even an hour-long file is ~120 MB.
    const chunks: Buffer[] = [];
    for await (const chunk of req.audio) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const fileBuf = Buffer.concat(chunks);

    const { body, contentType } = buildMultipart(
      req.fields,
      req.audioFilename,
      req.audioContentType,
      fileBuf,
    );

    const u = new URL(req.url);
    const isHttps = u.protocol === "https:";
    const transport = isHttps ? httpsRequest : httpRequest;

    return new Promise<WhisperxHttpResponse>((resolve, reject) => {
      const r = transport(
        {
          hostname: u.hostname,
          port: u.port || (isHttps ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method: "POST",
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(body.length),
          },
          timeout: req.timeoutMs,
        },
        (res) => {
          const respChunks: Buffer[] = [];
          res.on("data", (c) => respChunks.push(typeof c === "string" ? Buffer.from(c) : c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(respChunks).toString("utf8"),
            });
          });
          res.on("error", reject);
        },
      );
      r.on("error", reject);
      r.on("timeout", () => {
        r.destroy(new Error(`[worker/ai-gpu/whisperx] request timed out after ${req.timeoutMs}ms`));
      });
      r.write(body);
      r.end();
    });
  };
}

// --- activity surface ----------------------------------------------------

export interface WhisperWord {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface WhisperSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  /** Pseudo-probability (0..1) derived from WhisperX's
   *  `avg_logprob`. `null` when the upstream payload omitted it. */
  confidence: number | null;
  /** Speaker label from pyannote diarisation (e.g. `SPEAKER_00`),
   *  or `null` when diarisation was disabled (HUGGINGFACE_TOKEN
   *  unset). */
  speaker: string | null;
  words: WhisperWord[];
}

/** Quality preset → WhisperX model size. `max` uses the largest
 *  model; everything else falls back to the medium-large to keep
 *  inference time bounded. The whole point of the GPU path is the
 *  big model, so most callers will use `max`. */
export type QualityPreset = "draft" | "standard" | "max";

export interface RunWhisperInput {
  workspace_id: string;
  asset_id?: string | null;
  audio_uri: string;
  language?: string | null;
  quality?: QualityPreset | null;
  /** Explicit model override (e.g. `large-v3`). Takes precedence
   *  over `quality`. */
  model?: string | null;
  /** Override the per-workspace diarisation setting. Defaults to
   *  `true`; the Python service silently skips diarisation when
   *  `HUGGINGFACE_TOKEN` isn't set, regardless of this flag. */
  diarize?: boolean | null;
}

export interface RunWhisperResult {
  workspace_id: string;
  asset_id: string | null;
  /** `whisperx/<model>` — useful for the `transcripts.model` column. */
  model: string;
  /** Deterministic identifier for the (backend, model, compute)
   *  triple. Used by T-040's `UNIQUE(asset_id, model)` dedup. */
  model_sha256: string;
  language: string;
  duration_ms: number;
  segments: WhisperSegment[];
}

function resolveModelName(
  model: string | null | undefined,
  quality: QualityPreset | null | undefined,
): string {
  if (model && model.length > 0) return model;
  switch (quality) {
    case "draft":
      return process.env["WHISPERX_DRAFT_MODEL"] ?? "small";
    case "standard":
      return process.env["WHISPERX_STANDARD_MODEL"] ?? "medium";
    case "max":
    case null:
    case undefined:
      return process.env["WHISPERX_MODEL"] ?? "large-v3";
  }
}

/**
 * Run WhisperX against the given audio URI and return the parsed
 * transcript.
 */
export async function runWhisper(input: RunWhisperInput): Promise<RunWhisperResult> {
  if (!input?.workspace_id) {
    throw new Error("[worker/ai-gpu/runWhisper] workspace_id is required");
  }
  if (!input.audio_uri) {
    throw new Error("[worker/ai-gpu/runWhisper] audio_uri is required");
  }
  // Throws on a malformed URI — same defensive parse the ai-cpu
  // adapter does.
  parseS3Uri(input.audio_uri);

  const url = process.env["WHISPERX_URL"] ?? "http://whisperx:8000";
  const transcribeUrl = `${url.replace(/\/$/, "")}/transcribe`;
  const timeoutMs = Number(process.env["WHISPERX_TIMEOUT_MS"] ?? "1800000"); // 30 min
  const modelName = resolveModelName(input.model ?? null, input.quality ?? null);

  const client = getStorage();
  const head = await client.head(input.audio_uri);
  const audio = await client.getStream(input.audio_uri);

  const fields: Record<string, string> = {
    diarize: input.diarize === false ? "false" : "true",
  };
  if (input.language) fields["language"] = input.language;
  if (modelName) fields["model"] = modelName;

  const resp = await getHttpClient()({
    url: transcribeUrl,
    audio,
    audioFilename: `${(input.asset_id ?? "asset").replace(/[^a-zA-Z0-9_-]/g, "_")}.audio`,
    audioContentType: head.contentType ?? "audio/wav",
    fields,
    timeoutMs,
  });

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `[worker/ai-gpu/runWhisper] whisperx returned HTTP ${resp.status}: ${resp.body.slice(0, 500)}`,
    );
  }

  let parsed: WhisperxApiResponse;
  try {
    parsed = JSON.parse(resp.body) as WhisperxApiResponse;
  } catch (err) {
    throw new Error(
      `[worker/ai-gpu/runWhisper] whisperx returned non-JSON body: ${(err as Error).message}`,
    );
  }

  if (
    typeof parsed.model !== "string" ||
    typeof parsed.model_sha256 !== "string" ||
    typeof parsed.language !== "string" ||
    typeof parsed.duration_ms !== "number" ||
    !Array.isArray(parsed.segments)
  ) {
    throw new Error("[worker/ai-gpu/runWhisper] whisperx response is missing required fields");
  }

  const segments: WhisperSegment[] = parsed.segments.map((s, idx) => {
    if (typeof s.start_ms !== "number" || typeof s.end_ms !== "number") {
      throw new Error(`[worker/ai-gpu/runWhisper] segment ${idx} missing start_ms/end_ms`);
    }
    if (s.end_ms < s.start_ms) {
      throw new Error(`[worker/ai-gpu/runWhisper] segment ${idx} has end_ms < start_ms`);
    }
    return {
      start_ms: s.start_ms,
      end_ms: s.end_ms,
      text: typeof s.text === "string" ? s.text : "",
      confidence:
        typeof s.confidence === "number" && Number.isFinite(s.confidence)
          ? Math.max(0, Math.min(1, s.confidence))
          : null,
      speaker: typeof s.speaker === "string" && s.speaker.length > 0 ? s.speaker : null,
      words: Array.isArray(s.words)
        ? s.words.map((w) => ({
            start_ms: typeof w.start_ms === "number" ? w.start_ms : 0,
            end_ms: typeof w.end_ms === "number" ? w.end_ms : 0,
            text: typeof w.text === "string" ? w.text : "",
          }))
        : [],
    };
  });

  return {
    workspace_id: input.workspace_id,
    asset_id: input.asset_id ?? null,
    model: parsed.model,
    model_sha256: parsed.model_sha256,
    language: parsed.language,
    duration_ms: parsed.duration_ms,
    segments,
  };
}

// --- wire-shape interfaces (private) -------------------------------------

interface WhisperxApiWord {
  start_ms?: unknown;
  end_ms?: unknown;
  text?: unknown;
}

interface WhisperxApiSegment {
  start_ms?: unknown;
  end_ms?: unknown;
  text?: unknown;
  confidence?: unknown;
  speaker?: unknown;
  words?: WhisperxApiWord[];
}

interface WhisperxApiResponse {
  model?: unknown;
  model_sha256?: unknown;
  language?: unknown;
  duration_ms?: unknown;
  segments?: WhisperxApiSegment[];
}
