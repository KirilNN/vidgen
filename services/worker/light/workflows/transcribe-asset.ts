/**
 * services/worker/light/workflows/transcribe-asset —
 * `TranscribeAssetWorkflow` (T-040).
 *
 * Wires `runWhisper` (ai-cpu) into the persistence flow:
 *
 *   1. `loadAudio`            — fetch the audio rendition's URI.
 *   2. `runWhisper` (ai-cpu)  — produce segments + words.
 *   3. `persistTranscript`    — POST /internal/transcripts (idempotent
 *                              on `(asset_id, model)` via migration 0003).
 *   4. `publishAssetTranscribed` — emit `asset.transcribed` on the bus.
 *
 * Idempotency: workflow id is `transcribe-{asset_id}-{quality}` (set
 * by `enqueueTranscription`), so a retry collapses onto a single run.
 * Even if Temporal lost the workflow run state and a duplicate run
 * landed, the API's unique index ensures the second `persistTranscript`
 * returns `deduped: true` and the workflow still emits the event with
 * the same transcript_id.
 *
 * Architecture refs:
 *   - §3.2 F2.4 — transcript pipeline.
 *   - §5.1     — Postgres metadata only; all writes via the API.
 *   - §6.1/6.2 — long ops as Temporal workflows; cross-queue activities
 *               via `proxyActivities({ taskQueue })`.
 *   - §11      — `workspace_id` on every activity input + every event.
 */
import { proxyActivities } from "@temporalio/workflow";

import type * as lightActivities from "../activities/index.js";
import type * as aiCpuActivities from "../../ai-cpu/activities/index.js";

const light = proxyActivities<typeof lightActivities>({
  // 5 min covers a generous worst case for the small API/storage
  // round-trips here (loadAudio, persistTranscript, publishEvent).
  startToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 5 },
});

// Whisper itself is the long-running step. First run on a fresh worker
// also has to download the ggml model (~466 MB for `ggml-small`), so
// the timeout must accommodate cold-start in addition to inference time.
// 30 min is the same envelope the media pool uses for transcodes.
const aiCpu = proxyActivities<typeof aiCpuActivities>({
  taskQueue: "ai-cpu",
  startToCloseTimeout: "30 minutes",
  retry: { maximumAttempts: 3 },
});

export interface TranscribeAssetWorkflowInput {
  workspace_id: string;
  asset_id: string;
  /** Audio rendition URI (s3://media-derived/…). Mandatory — the
   *  caller (`enqueueTranscription`) already has it from the
   *  preceding `extractAudio` activity; we accept it as input rather
   *  than re-fetching to keep the workflow stateless. */
  audio_uri: string;
  language?: string | null;
  quality?: "draft" | "standard" | "max" | null;
}

export interface TranscribeAssetWorkflowResult {
  workspace_id: string;
  asset_id: string;
  transcript_id: string;
  language: string;
  model: string;
  word_count: number;
  /** True when the API already had a transcript for `(asset_id, model)`. */
  deduped: boolean;
}

/**
 * Workflow entrypoint. The name MUST match the string passed to
 * `client.workflow.start("TranscribeAssetWorkflow", …)` in
 * `enqueue-transcription.ts`.
 */
export async function TranscribeAssetWorkflow(
  input: TranscribeAssetWorkflowInput,
): Promise<TranscribeAssetWorkflowResult> {
  // Defensive guard. Workflow code can't reach into env or random
  // numbers — but it CAN validate inputs.
  if (!input?.workspace_id) {
    throw new Error("[TranscribeAssetWorkflow] workspace_id is required");
  }
  if (!input.asset_id) {
    throw new Error("[TranscribeAssetWorkflow] asset_id is required");
  }

  // Step 1: confirm the audio rendition exists (and is accessible to
  // this workspace). Even though `audio_uri` is provided by the caller,
  // we re-validate via the API so a stale enqueue can't run whisper
  // against a rendition the user has since deleted.
  const audio = await light.loadAudio({
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
  });

  // Step 2: transcription on ai-cpu. We pass the URI we just
  // validated (not `input.audio_uri`) so a renamed/moved rendition
  // gets picked up automatically.
  const whisper = await aiCpu.runWhisper({
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    audio_uri: audio.audio_uri,
    language: input.language ?? null,
    quality: input.quality ?? null,
  });

  // Step 3: persist via the API. Idempotent on (asset_id, model).
  const persisted = await light.persistTranscript({
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    language: whisper.language,
    model: whisper.model,
    segments: whisper.segments.map((s) => ({
      start_ms: s.start_ms,
      end_ms: s.end_ms,
      text: s.text,
      confidence: s.confidence,
      // Speaker stays null for whisper.cpp (no diarization). T-042's
      // WhisperX adapter will populate it.
      speaker: null,
      words: s.words.map((w) => ({
        start_ms: w.start_ms,
        end_ms: w.end_ms,
        text: w.text,
      })),
    })),
  });

  // Step 4: emit. We emit on both fresh and deduped paths so
  // subscribers always see resolution for a successful workflow run.
  await light.publishAssetTranscribed({
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    transcript_id: persisted.transcript_id,
    language: persisted.language,
    model: persisted.model,
    word_count: persisted.word_count,
  });

  return {
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    transcript_id: persisted.transcript_id,
    language: persisted.language,
    model: persisted.model,
    word_count: persisted.word_count,
    deduped: persisted.deduped,
  };
}
