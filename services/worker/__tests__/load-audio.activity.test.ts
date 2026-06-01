/**
 * services/worker — loadAudio activity tests (T-040).
 *
 * Pure unit tests with a recorder API client. Verifies:
 *   1. returns the audio rendition's URI on a hit.
 *   2. throws (not returns null) on a miss — the workflow has no
 *      recovery path if audio is missing.
 *   3. enforces workspace_id and asset_id input shape.
 *   4. propagates transport errors so Temporal can retry.
 */
import { afterEach, describe, expect, it } from "vitest";
import { __setApiClientForLoadAudioTests, loadAudio } from "../light/activities/load-audio.js";
import type { AudioRenditionResult, InternalApiClient } from "../light/activities/api-client.js";

const WS = "ws_test";
const ASSET = "11111111-1111-4111-8111-111111111111";

interface Recorder extends InternalApiClient {
  calls: Array<{ workspaceId: string; assetId: string }>;
}

function buildApi(
  opts: {
    result?: AudioRenditionResult | null;
    throws?: Error;
  } = {},
): Recorder {
  const calls: Array<{ workspaceId: string; assetId: string }> = [];
  return {
    calls,
    async postAsset() {
      throw new Error("postAsset must not be called in loadAudio tests");
    },
    async postRendition() {
      throw new Error("postRendition must not be called in loadAudio tests");
    },
    async lookupAssetBySha256() {
      throw new Error("lookupAssetBySha256 must not be called in loadAudio tests");
    },
    async postTranscript() {
      throw new Error("postTranscript must not be called in loadAudio tests");
    },
    async getAudioRendition(workspaceId, assetId) {
      calls.push({ workspaceId, assetId });
      if (opts.throws) throw opts.throws;
      return opts.result ?? null;
    },
  };
}

afterEach(() => {
  __setApiClientForLoadAudioTests(undefined);
});

describe("loadAudio", () => {
  it("returns the audio URI on a hit", async () => {
    const hit: AudioRenditionResult = {
      rendition_id: "rend-1",
      asset_id: ASSET,
      workspace_id: WS,
      kind: "audio",
      uri: `s3://media-derived/${WS}/${ASSET}/audio.wav`,
      params_json: { sample_rate: 16000, channels: 1 },
      created_at: "2024-01-01T00:00:00.000Z",
    };
    const api = buildApi({ result: hit });
    __setApiClientForLoadAudioTests(api);

    const out = await loadAudio({ workspace_id: WS, asset_id: ASSET });
    expect(out).toEqual({
      workspace_id: WS,
      asset_id: ASSET,
      audio_uri: hit.uri,
      rendition_id: hit.rendition_id,
    });
    expect(api.calls).toEqual([{ workspaceId: WS, assetId: ASSET }]);
  });

  it("throws when no audio rendition exists", async () => {
    __setApiClientForLoadAudioTests(buildApi({ result: null }));
    await expect(loadAudio({ workspace_id: WS, asset_id: ASSET })).rejects.toThrow(
      /no audio rendition/,
    );
  });

  it("rejects missing workspace_id (arch §11)", async () => {
    __setApiClientForLoadAudioTests(buildApi());
    await expect(loadAudio({ workspace_id: "", asset_id: ASSET })).rejects.toThrow(
      /workspace_id is required/,
    );
  });

  it("rejects asset_id that is not a UUID", async () => {
    __setApiClientForLoadAudioTests(buildApi());
    for (const bad of ["", "not-a-uuid", "1234"]) {
      await expect(loadAudio({ workspace_id: WS, asset_id: bad })).rejects.toThrow(
        /asset_id missing or not a UUID/,
      );
    }
  });

  it("propagates transport errors", async () => {
    __setApiClientForLoadAudioTests(buildApi({ throws: new Error("ECONNRESET") }));
    await expect(loadAudio({ workspace_id: WS, asset_id: ASSET })).rejects.toThrow(/ECONNRESET/);
  });
});
