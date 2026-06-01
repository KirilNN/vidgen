/**
 * services/worker/light/activities/persist-transcript — wire a
 * `runWhisper` result into the API's `POST /internal/transcripts`
 * endpoint (T-040).
 *
 * The activity is intentionally a thin shim: it shape-maps the
 * `RunWhisperResult` (CPU/GPU agnostic) onto the API wire payload
 * and forwards it. The API is the single owner of Postgres writes
 * (arch §5.1), and idempotency lives there (UNIQUE(asset_id, model)
 * via migration 0003 — a duplicate call returns `deduped: true` and
 * the pre-existing word count).
 *
 * Why a separate activity vs. inline in the workflow?
 *   - The workflow function must stay deterministic — anything
 *     that crosses the network (api-client) belongs in an activity.
 *   - Keeping the API surface narrow means T-042 (GPU adapter) and
 *     any future engines just have to produce the same
 *     `RunWhisperResult` shape and this activity persists it
 *     unchanged.
 *
 * Architecture refs:
 *   - §5.1     — Postgres metadata only; bytes stay in object storage.
 *   - §6.2     — light pool = orchestration + narrow REST.
 *   - §11      — `workspace_id` on every write.
 */
import {
  getInternalApiClient,
  type InternalApiClient,
  type PostTranscriptInput,
  type PostTranscriptResult,
} from "./api-client.js";

let apiClient: InternalApiClient | undefined;

/** @internal */
export function __setApiClientForPersistTranscriptTests(
  client: InternalApiClient | undefined,
): void {
  apiClient = client;
}

function getApi(): InternalApiClient {
  if (!apiClient) apiClient = getInternalApiClient();
  return apiClient;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Mirrors the relevant slice of `RunWhisperResult` from
// services/worker/ai-cpu/activities/whisper.ts — duplicated here so
// the `light` pool's compile graph doesn't depend on `ai-cpu`'s
// (the two pools are deployed independently).
export interface PersistTranscriptSegmentInput {
  start_ms: number;
  end_ms: number;
  text: string;
  confidence: number | null;
  speaker?: string | null;
  words: { start_ms: number; end_ms: number; text: string }[];
}

export interface PersistTranscriptInput {
  workspace_id: string;
  asset_id: string;
  language: string;
  model: string;
  segments: PersistTranscriptSegmentInput[];
}

export interface PersistTranscriptResult {
  transcript_id: string;
  asset_id: string;
  workspace_id: string;
  language: string;
  model: string;
  version: number;
  word_count: number;
  deduped: boolean;
}

export async function persistTranscript(
  input: PersistTranscriptInput,
): Promise<PersistTranscriptResult> {
  if (!input?.workspace_id) {
    throw new Error("[worker/light/persistTranscript] workspace_id is required");
  }
  if (!input.asset_id || !UUID_RE.test(input.asset_id)) {
    throw new Error("[worker/light/persistTranscript] asset_id missing or not a UUID");
  }
  if (!input.language) {
    throw new Error("[worker/light/persistTranscript] language is required");
  }
  if (!input.model) {
    throw new Error("[worker/light/persistTranscript] model is required");
  }
  if (!Array.isArray(input.segments)) {
    throw new Error("[worker/light/persistTranscript] segments must be an array");
  }

  const wirePayload: PostTranscriptInput = {
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    language: input.language,
    model: input.model,
    segments: input.segments.map((s) => ({
      start_ms: s.start_ms,
      end_ms: s.end_ms,
      text: s.text,
      confidence: s.confidence,
      speaker: s.speaker ?? null,
      words: s.words.map((w) => ({
        start_ms: w.start_ms,
        end_ms: w.end_ms,
        text: w.text,
      })),
    })),
  };

  const result: PostTranscriptResult = await getApi().postTranscript(wirePayload);
  return {
    transcript_id: result.transcript_id,
    asset_id: result.asset_id,
    workspace_id: result.workspace_id,
    language: result.language,
    model: result.model,
    version: result.version,
    word_count: result.word_count,
    deduped: result.deduped,
  };
}
