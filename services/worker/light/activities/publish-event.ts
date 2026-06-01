/**
 * services/worker/light/activities/publish-event — typed event-bus
 * publishes from workflows (T-031).
 *
 * Activities, not workflows, do I/O. The workflow calls
 * `publishAssetIngested` after the asset row + renditions exist, and
 * the bus fan-outs land in Notifier (webhooks) + any future
 * subscribers.
 *
 * Architecture refs:
 *   - §6.1 — workflows publish domain events at the boundaries.
 *   - §9   — schemas live in `@vidgen/events`.
 *   - §11  — `workspace_id` is on every payload (the bus rejects
 *            otherwise).
 */
import { EventType } from "@vidgen/events";
import { getEventBus } from "./event-bus.js";

export interface PublishAssetIngestedInput {
  workspace_id: string;
  asset_id: string;
  source_uri: string;
  sha256: string;
  duration_ms: number;
  deduped?: boolean;
}

export async function publishAssetIngested(input: PublishAssetIngestedInput): Promise<void> {
  if (!input?.workspace_id) {
    throw new Error("[worker/light/publishAssetIngested] workspace_id is required");
  }
  const bus = await getEventBus();
  await bus.publish(EventType.AssetIngested, {
    workspace_id: input.workspace_id,
    emitted_at: new Date().toISOString(),
    asset_id: input.asset_id,
    source_uri: input.source_uri,
    sha256: input.sha256,
    duration_ms: input.duration_ms,
    ...(typeof input.deduped === "boolean" ? { deduped: input.deduped } : {}),
  });
}

/**
 * `asset.transcribed` is emitted by `TranscribeAssetWorkflow` (T-040)
 * after the transcript header + segments + words are durably written
 * via the API. Downstream subscribers (notifier, future search
 * indexer) consume it; T-043's re-transcribe path also emits a new
 * event when it bumps `transcripts.version`.
 *
 * On a deduped path the workflow may still emit so subscribers see
 * the resolution; the schema doesn't carry `deduped` because callers
 * don't distinguish (the transcript_id is the same).
 */
export interface PublishAssetTranscribedInput {
  workspace_id: string;
  asset_id: string;
  transcript_id: string;
  language: string;
  model: string;
  word_count: number;
}

export async function publishAssetTranscribed(input: PublishAssetTranscribedInput): Promise<void> {
  if (!input?.workspace_id) {
    throw new Error("[worker/light/publishAssetTranscribed] workspace_id is required");
  }
  if (!input.asset_id) {
    throw new Error("[worker/light/publishAssetTranscribed] asset_id is required");
  }
  if (!input.transcript_id) {
    throw new Error("[worker/light/publishAssetTranscribed] transcript_id is required");
  }
  if (!input.language) {
    throw new Error("[worker/light/publishAssetTranscribed] language is required");
  }
  if (!input.model) {
    throw new Error("[worker/light/publishAssetTranscribed] model is required");
  }
  if (!Number.isInteger(input.word_count) || input.word_count < 0) {
    throw new Error(
      "[worker/light/publishAssetTranscribed] word_count must be a non-negative integer",
    );
  }
  const bus = await getEventBus();
  await bus.publish(EventType.AssetTranscribed, {
    workspace_id: input.workspace_id,
    emitted_at: new Date().toISOString(),
    asset_id: input.asset_id,
    transcript_id: input.transcript_id,
    language: input.language,
    model: input.model,
    word_count: input.word_count,
  });
}
