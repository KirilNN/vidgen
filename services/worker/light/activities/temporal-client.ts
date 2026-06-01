/**
 * services/worker/light/activities/temporal-client — lazy Temporal
 * `Client` used to start child workflows from activities (T-040).
 *
 * Why an activity-side starter (instead of a workflow-to-workflow
 * `executeChild`)?
 *   - `IngestAssetWorkflow` and `TranscribeAssetWorkflow` are
 *     independent processes: ingest finishes when bytes + renditions
 *     are durable; transcribe runs as a separately-retryable workflow
 *     that the user can rerun (T-043) without re-ingesting. Coupling
 *     them as parent/child would make the parent's history grow with
 *     every transcription rerun.
 *   - Starting via the public `Client.workflow.start` API means the
 *     same code path is reachable from the API (e.g. a future
 *     "re-transcribe" endpoint) without duplicating logic.
 *
 * Mirrors `services/api/src/temporal-client.ts`. The starter is lazy
 * (Temporal connections are network calls; tests inject a stub
 * instead). Caches the underlying client for the worker's lifetime.
 *
 * Architecture refs:
 *   - §6.1 — long ops are Temporal workflows.
 *   - §6.2 — task queues mirror worker pools; transcribe is
 *           orchestration → light pool.
 */
import type { Client as TemporalClient } from "@temporalio/client";
import { TaskQueue } from "../../shared/task-queues.js";

export interface TranscribeAssetWorkflowInput {
  workspace_id: string;
  asset_id: string;
  audio_uri: string;
  /** BCP-47 language code or null/undefined to auto-detect. */
  language?: string | null;
  /** Quality preset → model size mapping in `runWhisper`. */
  quality?: "draft" | "standard" | "max" | null;
}

export interface TranscribeAssetWorkflowHandle {
  workflowId: string;
  runId: string;
}

export type TranscribeWorkflowStarter = (
  input: TranscribeAssetWorkflowInput,
) => Promise<TranscribeAssetWorkflowHandle>;

let cachedClient: TemporalClient | undefined;
let cachedStarter: TranscribeWorkflowStarter | undefined;

/**
 * Slugify a model identifier (`whisper.cpp/ggml-small`,
 * `whisperx/large-v3`) for use inside a Temporal workflow ID. Allowed
 * charset is `[A-Za-z0-9_\-.]`. Without this, `enqueueTranscription`
 * couldn't safely embed the model name (slashes and arbitrary
 * characters reach the workflow id verbatim).
 */
export function modelSlugForWorkflowId(model: string): string {
  return model.replace(/[^A-Za-z0-9_\-.]/g, "-");
}

async function buildTemporalClient(): Promise<TemporalClient> {
  const address = process.env["TEMPORAL_ADDRESS"] ?? "temporal:7233";
  const namespace = process.env["TEMPORAL_NAMESPACE"] ?? "default";
  const { Client, Connection } = await import("@temporalio/client");
  const connection = await Connection.connect({ address });
  return new Client({ connection, namespace });
}

export async function getTranscribeWorkflowStarter(): Promise<TranscribeWorkflowStarter> {
  if (cachedStarter) return cachedStarter;
  const client = await buildTemporalClient();
  cachedClient = client;
  const starter: TranscribeWorkflowStarter = async (input) => {
    // We don't know the actual model the workflow will pick (it
    // resolves quality → model inside `runWhisper`), so the workflow
    // id keys on `quality` instead of `model`. That keeps idempotency
    // intact: re-triggering the same workflow with the same quality
    // collapses onto a single run; rerunning with a different
    // quality starts a new (parallel) workflow.
    const qualitySlug = input.quality ?? "default";
    const handle = await client.workflow.start("TranscribeAssetWorkflow", {
      taskQueue: TaskQueue.Light,
      workflowId: `transcribe-${input.asset_id}-${qualitySlug}`,
      args: [input],
    });
    return { workflowId: handle.workflowId, runId: handle.firstExecutionRunId };
  };
  cachedStarter = starter;
  return starter;
}

/** Idempotent close used by tests / graceful shutdown hooks. */
export async function closeTranscribeTemporalClient(): Promise<void> {
  const client = cachedClient;
  cachedClient = undefined;
  cachedStarter = undefined;
  if (client) {
    await client.connection.close();
  }
}

/** @internal — test hook. */
export function __setTranscribeWorkflowStarterForTests(
  starter: TranscribeWorkflowStarter | undefined,
): void {
  cachedStarter = starter;
}
