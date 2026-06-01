/**
 * services/worker/light/activities/enqueue-transcription — start the
 * `TranscribeAssetWorkflow` from `IngestAssetWorkflow` (T-040).
 *
 * Previously a structured no-op placeholder (T-031). Now starts a
 * separate Temporal workflow on the `light` queue with a workflow id
 * keyed on `{asset_id, quality}`. That workflow id collapses retries
 * of the same upload onto a single run while letting a future
 * re-transcribe path (T-043) start a new run with a different
 * quality and have it coexist with the original.
 *
 * The transcribe workflow runs separately from ingest because:
 *   - Users can rerun transcription (different language / higher
 *     quality model) without re-ingesting bytes (T-043).
 *   - Coupling them as `executeChild` would balloon the ingest
 *     workflow's history with every retranscribe.
 *
 * Architecture refs:
 *   - §3.2 F2.4 — Whisper consumes the 16 kHz mono WAV from `extractAudio`.
 *   - §6.1     — long ops as Temporal workflows.
 *   - §6.2     — orchestration is the light pool's job.
 *   - §11      — `workspace_id` on every workflow input.
 */
import { getTranscribeWorkflowStarter } from "./temporal-client.js";

export interface EnqueueTranscriptionInput {
  workspace_id: string;
  asset_id: string;
  audio_uri: string;
  /** Optional BCP-47 language. Null/undefined → auto-detect in Whisper. */
  language?: string | null;
  /** Optional quality preset; ingest's default (omitted) lets the
   *  transcribe workflow apply its standard model (ggml-small). */
  quality?: "draft" | "standard" | "max" | null;
}

export interface EnqueueTranscriptionResult {
  workspace_id: string;
  asset_id: string;
  /** True once the child workflow start succeeded. */
  enqueued: boolean;
  /** The newly-started (or re-attached) workflow's id; useful for
   *  observability and links in the UI. */
  workflow_id: string;
  /** The first execution's run id; useful for logs only — retries
   *  produce new run ids under the same workflow id. */
  run_id: string;
}

export async function enqueueTranscription(
  input: EnqueueTranscriptionInput,
): Promise<EnqueueTranscriptionResult> {
  if (!input?.workspace_id) {
    throw new Error("[worker/light/enqueueTranscription] workspace_id is required");
  }
  if (!input.asset_id || !input.audio_uri) {
    throw new Error("[worker/light/enqueueTranscription] asset_id and audio_uri are required");
  }
  const starter = await getTranscribeWorkflowStarter();
  const handle = await starter({
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    audio_uri: input.audio_uri,
    language: input.language ?? null,
    quality: input.quality ?? null,
  });
  return {
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    enqueued: true,
    workflow_id: handle.workflowId,
    run_id: handle.runId,
  };
}
