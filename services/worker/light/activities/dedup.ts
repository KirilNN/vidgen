/**
 * services/worker/light/activities/dedup — content-addressed dedup
 * primitive (T-033).
 *
 * Looks up an existing asset by `(workspace_id, sha256)` and returns
 * its metadata or `null` on a miss. The IngestAssetWorkflow uses this
 * to hydrate `duration_ms` (and other persistent fields) on the
 * published `asset.ingested` event when `finalizeUpload` reports a
 * dedup hit — so consumers see the same metadata they would have on
 * the original ingest.
 *
 * Why a separate activity (rather than inlining the lookup inside
 * `finalizeUpload`):
 *
 *   - Dedup is a first-class architectural primitive (E6) that other
 *     future workflows can reuse (e.g. a "did we already ingest this
 *     URL?" gate, batch reconciliation jobs).
 *   - Keeps `finalizeUpload` focused on the byte-side concerns
 *     (stream-hash, server-side copy, atomic upsert) and the
 *     lookup-only path purely metadata.
 *   - Activities have their own retry policy. A transient API blip
 *     on the lookup doesn't fail the whole workflow — Temporal
 *     retries the activity in isolation.
 *
 * Architecture refs:
 *   - E6   — everything content-addressed; sha256 is the dedup key.
 *   - §5.1 — Postgres metadata only; lookup goes through the API
 *            (which owns the writer role) — never direct from worker.
 *   - §6.2 — light pool = orchestration + narrow REST calls.
 *   - §11  — `workspace_id` on every request; the API's RLS gates
 *            the actual row visibility.
 */
import {
  getInternalApiClient,
  type InternalApiClient,
  type LookupAssetResult,
} from "./api-client.js";

let apiClient: InternalApiClient | undefined;

/** @internal */
export function __setApiClientForDedupTests(client: InternalApiClient | undefined): void {
  apiClient = client;
}

function getApi(): InternalApiClient {
  if (!apiClient) apiClient = getInternalApiClient();
  return apiClient;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export interface LookupExistingAssetInput {
  workspace_id: string;
  sha256: string;
}

/**
 * Same shape as the API's `/internal/assets/by-sha256` wire payload.
 * Re-exporting via the dedicated activity name keeps the workflow's
 * type imports cohesive ("the dedup activity returns a dedup
 * result").
 */
export type LookupExistingAssetResult = LookupAssetResult;

/**
 * Look up an existing asset in the workspace by content hash.
 * Returns the matching asset wire payload on a hit, `null` on a
 * miss. Throws on transport / 5xx errors so Temporal retries.
 */
export async function lookupExistingAsset(
  input: LookupExistingAssetInput,
): Promise<LookupExistingAssetResult | null> {
  if (!input?.workspace_id) {
    throw new Error("[worker/light/lookupExistingAsset] workspace_id is required");
  }
  if (!input.sha256 || !SHA256_RE.test(input.sha256)) {
    throw new Error(
      "[worker/light/lookupExistingAsset] sha256 missing or not 64 lowercase hex chars",
    );
  }
  return getApi().lookupAssetBySha256(input.workspace_id, input.sha256);
}
