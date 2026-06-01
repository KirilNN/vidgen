/**
 * services/worker/light/activities/load-audio — fetch the audio
 * rendition URI for an asset (T-040).
 *
 * The `TranscribeAssetWorkflow` needs the URI of the 16 kHz mono WAV
 * the ingest pipeline produces (via T-032's `extractAudio` activity)
 * before it can hand the bytes to `runWhisper`. This activity wraps
 * the read against the API's `GET /internal/assets/:id/audio-rendition`
 * endpoint so the workflow itself stays deterministic.
 *
 * Failure modes:
 *   - 404 (asset missing OR no audio rendition yet) → throws a
 *     non-retryable-looking message so a stuck dependency surfaces
 *     loudly. Temporal still retries per the workflow's retry policy
 *     (the activity is idempotent — a re-attempt just re-reads).
 *   - 5xx / network → throws; the api-client already retries inside,
 *     but the activity-level retry handles longer outages.
 *
 * Architecture refs:
 *   - §3.2 F2.4 — transcript pipeline consumes the audio rendition.
 *   - §5.1     — Postgres metadata only; URI lookup goes through the
 *               API (the worker doesn't hold a DB handle).
 *   - §6.2     — light pool = orchestration + narrow REST calls.
 *   - §11      — `workspace_id` is required on every call; the API
 *               enforces RLS visibility on the lookup.
 */
import {
  getInternalApiClient,
  type AudioRenditionResult,
  type InternalApiClient,
} from "./api-client.js";

let apiClient: InternalApiClient | undefined;

/** @internal */
export function __setApiClientForLoadAudioTests(client: InternalApiClient | undefined): void {
  apiClient = client;
}

function getApi(): InternalApiClient {
  if (!apiClient) apiClient = getInternalApiClient();
  return apiClient;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface LoadAudioInput {
  workspace_id: string;
  asset_id: string;
}

export interface LoadAudioResult {
  workspace_id: string;
  asset_id: string;
  /** `s3://media-derived/{ws}/{asset}/audio.wav` (or hosted equivalent). */
  audio_uri: string;
  /** Echoed for observability; tests rely on this. */
  rendition_id: string;
}

export async function loadAudio(input: LoadAudioInput): Promise<LoadAudioResult> {
  if (!input?.workspace_id) {
    throw new Error("[worker/light/loadAudio] workspace_id is required");
  }
  if (!input.asset_id || !UUID_RE.test(input.asset_id)) {
    throw new Error("[worker/light/loadAudio] asset_id missing or not a UUID");
  }
  const audio: AudioRenditionResult | null = await getApi().getAudioRendition(
    input.workspace_id,
    input.asset_id,
  );
  if (!audio) {
    // Surface a descriptive error rather than returning null — the
    // workflow has no recovery path if the audio is missing, and a
    // clear failure mode is better than silent skips. Temporal will
    // still retry per the workflow's policy (the rendition may land
    // moments later if the ingest pipeline is concurrent).
    throw new Error(
      `[worker/light/loadAudio] no audio rendition for asset ${input.asset_id} in ws ${input.workspace_id}`,
    );
  }
  return {
    workspace_id: input.workspace_id,
    asset_id: input.asset_id,
    audio_uri: audio.uri,
    rendition_id: audio.rendition_id,
  };
}
