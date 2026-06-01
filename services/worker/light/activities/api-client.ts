/**
 * services/worker/light/activities/api-client — internal HTTP client
 * for worker → API metadata writes (T-031).
 *
 * The light pool's activities POST to `/internal/assets` and
 * `/internal/renditions` to commit the rows the IngestAssetWorkflow
 * produces. Direct DB access from the worker would couple the worker
 * to Postgres + Drizzle (architecture violation: storage is an
 * adapter, the API owns metadata writes).
 *
 * Auth is the same HMAC shared token tusd uses
 * (`API_INTERNAL_TOKEN`, falls back to `APP_SECRET`).
 *
 * Architecture refs:
 *   - §5.1 — Postgres metadata only; the API owns the writer role.
 *   - §6.2 — light pool = orchestration; activities call services
 *            via narrow interfaces.
 *   - §11  — workspace_id is in every request body; the API verifies
 *            it via `withWorkspace`.
 */
import { setTimeout as sleep } from "node:timers/promises";

const INTERNAL_TOKEN_HEADER = "x-vidgen-internal-token";

export interface ApiClientOptions {
  baseUrl: string;
  token: string;
  /** Per-request timeout in ms; defaults to 10s. */
  timeoutMs?: number;
  /** Retries on 5xx / network errors; defaults to 3 (1 attempt + 2 retries). */
  retries?: number;
}

export interface InternalApiClient {
  postAsset(input: PostAssetInput): Promise<PostAssetResult>;
  postRendition(input: PostRenditionInput): Promise<PostRenditionResult>;
  /**
   * Read-only sha256 lookup (T-033). Returns the existing asset's
   * metadata when one is present in the workspace; returns `null` on
   * a 404. Anything else throws — the activity's retry policy will
   * recover transient 5xx.
   */
  lookupAssetBySha256(workspaceId: string, sha256: string): Promise<LookupAssetResult | null>;
  /**
   * Read-only audio-rendition lookup (T-040). Returns the audio
   * rendition (kind === "audio") for an asset in the given workspace,
   * or `null` on a 404 (either the asset doesn't exist or has no
   * audio rendition yet).
   */
  getAudioRendition(workspaceId: string, assetId: string): Promise<AudioRenditionResult | null>;
  /**
   * Write transcript header + segments + words. Idempotent on
   * (asset_id, model): a re-run with the same model returns the
   * existing row with `deduped: true` and the pre-existing
   * `word_count` (T-040).
   */
  postTranscript(input: PostTranscriptInput): Promise<PostTranscriptResult>;
}

export interface PostAssetInput {
  workspace_id: string;
  asset_id?: string;
  source_uri: string;
  sha256: string;
  mime: string;
  duration_ms?: number | null;
  created_by?: string | null;
  captured_via?: string | null;
  tier_at_upload?: string | null;
}

export interface PostAssetResult {
  asset_id: string;
  workspace_id: string;
  source_uri: string;
  sha256: string;
  mime: string;
  duration_ms: number | null;
  deduped: boolean;
}

export interface PostRenditionInput {
  workspace_id: string;
  asset_id: string;
  kind: string;
  uri: string;
  params_json?: Record<string, unknown>;
}

export interface PostRenditionResult {
  rendition_id: string;
  asset_id: string;
  workspace_id: string;
  kind: string;
  uri: string;
}

/**
 * Shape returned by `GET /internal/assets/by-sha256` (T-033). Matches
 * the persistent asset row's wire form. `duration_ms` is `null` for
 * legacy/in-flight rows that haven't had a probe land yet.
 */
export interface LookupAssetResult {
  asset_id: string;
  workspace_id: string;
  source_uri: string;
  sha256: string;
  mime: string;
  duration_ms: number | null;
  created_by: string | null;
  captured_via: string | null;
  tier_at_upload: string | null;
  created_at: string;
}

/**
 * Shape returned by `GET /internal/assets/:assetId/audio-rendition`
 * (T-040). Mirrors the rendition wire payload but narrowed to the
 * fields the workflow actually consumes — primarily the `uri` so
 * `runWhisper` can stream the bytes.
 */
export interface AudioRenditionResult {
  rendition_id: string;
  asset_id: string;
  workspace_id: string;
  kind: string;
  uri: string;
  params_json: Record<string, unknown>;
  created_at: string;
}

export interface PostTranscriptWordInput {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface PostTranscriptSegmentInput {
  start_ms: number;
  end_ms: number;
  text: string;
  /** Mean per-token probability (0..1); will be stored as integer percent. */
  confidence?: number | null;
  /** Diarization label; nullable (T-042 populates this on the GPU path). */
  speaker?: string | null;
  words: PostTranscriptWordInput[];
}

export interface PostTranscriptInput {
  workspace_id: string;
  asset_id: string;
  language: string;
  /** `<engine>/<model>` (e.g. `whisper.cpp/ggml-small`). */
  model: string;
  segments: PostTranscriptSegmentInput[];
}

export interface PostTranscriptResult {
  transcript_id: string;
  asset_id: string;
  workspace_id: string;
  language: string;
  model: string;
  version: number;
  word_count: number;
  deduped: boolean;
  created_at: string;
}

/**
 * Build a small fetch-based client with simple exponential backoff for
 * 5xx / network errors. We do NOT retry on 4xx — those are
 * programming bugs that retries would only mask.
 */
export function createInternalApiClient(opts: ApiClientOptions): InternalApiClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxAttempts = Math.max(1, opts.retries ?? 3);

  /**
   * Generic retrying fetch. `allow404=true` makes the caller see
   * `null` instead of an error when the response is a clean 404 —
   * used by the read-only lookup endpoints (T-033).
   */
  async function send<TOut>(
    path: string,
    init: { method: "GET"; body?: undefined } | { method: "POST"; body: unknown },
    allow404 = false,
  ): Promise<TOut | null> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${base}${path}`, {
          method: init.method,
          headers: {
            "content-type": "application/json",
            [INTERNAL_TOKEN_HEADER]: opts.token,
          },
          ...(init.method === "POST" ? { body: JSON.stringify(init.body) } : {}),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.status >= 200 && res.status < 300) {
          return (await res.json()) as TOut;
        }
        if (allow404 && res.status === 404) {
          return null;
        }
        if (res.status >= 400 && res.status < 500) {
          const text = await res.text().catch(() => "(no body)");
          throw new Error(`api ${path} returned ${res.status}: ${text}`);
        }
        lastErr = new Error(`api ${path} returned ${res.status}`);
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
      }
      if (attempt < maxAttempts) {
        await sleep(200 * 2 ** (attempt - 1));
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`api ${path} failed after ${maxAttempts} attempts`);
  }

  async function post<TIn, TOut>(path: string, body: TIn): Promise<TOut> {
    const result = await send<TOut>(path, { method: "POST", body });
    if (result === null) {
      // Unreachable: post() never sets allow404, so send() either
      // returns the parsed body or throws.
      throw new Error(`api ${path}: unexpected null result`);
    }
    return result;
  }

  return {
    async postAsset(input) {
      return post<PostAssetInput, PostAssetResult>("/internal/assets", input);
    },
    async postRendition(input) {
      return post<PostRenditionInput, PostRenditionResult>("/internal/renditions", input);
    },
    async lookupAssetBySha256(workspaceId, sha256) {
      const qs = new URLSearchParams({ workspace_id: workspaceId, sha256 }).toString();
      return send<LookupAssetResult>(`/internal/assets/by-sha256?${qs}`, { method: "GET" }, true);
    },
    async getAudioRendition(workspaceId, assetId) {
      const qs = new URLSearchParams({ workspace_id: workspaceId }).toString();
      return send<AudioRenditionResult>(
        `/internal/assets/${encodeURIComponent(assetId)}/audio-rendition?${qs}`,
        { method: "GET" },
        true,
      );
    },
    async postTranscript(input) {
      return post<PostTranscriptInput, PostTranscriptResult>("/internal/transcripts", input);
    },
  };
}

let cachedClient: InternalApiClient | undefined;

/**
 * Lazy default client wired from env. Tests use
 * `__setInternalApiClientForTests` to inject a fake.
 */
export function getInternalApiClient(): InternalApiClient {
  if (cachedClient) return cachedClient;
  const baseUrl = process.env["API_INTERNAL_URL"];
  // Empty string is a possible compose-injected value when the env var
  // is declared without a default. Treat blank as "fall through to
  // APP_SECRET" instead of failing the activity at runtime.
  const tokenRaw = process.env["API_INTERNAL_TOKEN"];
  const token = tokenRaw && tokenRaw.length > 0 ? tokenRaw : process.env["APP_SECRET"];
  if (!baseUrl) {
    throw new Error("api-client: API_INTERNAL_URL is required");
  }
  if (!token) {
    throw new Error("api-client: API_INTERNAL_TOKEN or APP_SECRET is required");
  }
  cachedClient = createInternalApiClient({ baseUrl, token });
  return cachedClient;
}

/** @internal */
export function __setInternalApiClientForTests(client: InternalApiClient | undefined): void {
  cachedClient = client;
}
