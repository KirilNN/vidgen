/**
 * services/worker — lookupExistingAsset activity tests (T-033).
 *
 * Pure unit tests: the internal API client is replaced with a
 * recorder. We verify the activity:
 *
 *   1. returns the asset wire payload on a hit (incl. duration_ms).
 *   2. returns `null` on a miss (the API surfaces 404 → null).
 *   3. forwards both workspace_id and sha256 to the api-client.
 *   4. enforces workspace_id and sha256 input shape (arch §11 + E6).
 *   5. propagates transport errors so Temporal can retry.
 */
import { afterEach, describe, expect, it } from "vitest";
import { __setApiClientForDedupTests, lookupExistingAsset } from "../light/activities/dedup.js";
import type {
  InternalApiClient,
  LookupAssetResult,
  PostAssetInput,
  PostAssetResult,
  PostRenditionInput,
  PostRenditionResult,
} from "../light/activities/api-client.js";

const WS = "ws_test";
const SHA = "a".repeat(64);

interface Recorder extends InternalApiClient {
  lookups: Array<{ workspaceId: string; sha256: string }>;
}

function buildApi(
  opts: {
    result?: LookupAssetResult | null;
    throws?: Error;
  } = {},
): Recorder {
  const lookups: Array<{ workspaceId: string; sha256: string }> = [];
  return {
    lookups,
    async postAsset(input: PostAssetInput): Promise<PostAssetResult> {
      // Not exercised in this test file; throw if accidentally called.
      throw new Error(`postAsset should not be called in dedup tests (input=${input.sha256})`);
    },
    async postRendition(input: PostRenditionInput): Promise<PostRenditionResult> {
      throw new Error(`postRendition should not be called in dedup tests (input=${input.kind})`);
    },
    async lookupAssetBySha256(workspaceId, sha256) {
      lookups.push({ workspaceId, sha256 });
      if (opts.throws) throw opts.throws;
      return opts.result ?? null;
    },
    async getAudioRendition() {
      throw new Error("getAudioRendition must not be called in dedup tests");
    },
    async postTranscript() {
      throw new Error("postTranscript must not be called in dedup tests");
    },
  };
}

afterEach(() => {
  __setApiClientForDedupTests(undefined);
});

describe("lookupExistingAsset", () => {
  it("returns the asset wire payload on a hit", async () => {
    const hit: LookupAssetResult = {
      asset_id: "11111111-1111-4111-8111-111111111111",
      workspace_id: WS,
      source_uri: `s3://media-raw/${WS}/11111111/source.mp4`,
      sha256: SHA,
      mime: "video/mp4",
      duration_ms: 42_000,
      created_by: null,
      captured_via: "tus",
      tier_at_upload: "free",
      created_at: "2024-01-01T00:00:00.000Z",
    };
    const api = buildApi({ result: hit });
    __setApiClientForDedupTests(api);

    const out = await lookupExistingAsset({ workspace_id: WS, sha256: SHA });

    expect(out).toEqual(hit);
    expect(api.lookups).toEqual([{ workspaceId: WS, sha256: SHA }]);
  });

  it("returns null on a miss (no asset for that sha256)", async () => {
    const api = buildApi({ result: null });
    __setApiClientForDedupTests(api);

    const out = await lookupExistingAsset({ workspace_id: WS, sha256: SHA });
    expect(out).toBeNull();
    expect(api.lookups).toHaveLength(1);
  });

  it("rejects missing workspace_id (arch §11)", async () => {
    __setApiClientForDedupTests(buildApi());
    await expect(lookupExistingAsset({ workspace_id: "", sha256: SHA })).rejects.toThrow(
      /workspace_id is required/,
    );
  });

  it("rejects malformed sha256 (E6 — must be 64 lowercase hex)", async () => {
    __setApiClientForDedupTests(buildApi());
    for (const bad of ["", "not-hex", "A".repeat(64), "0".repeat(63), "0".repeat(65)]) {
      await expect(lookupExistingAsset({ workspace_id: WS, sha256: bad })).rejects.toThrow(
        /sha256 missing or not 64 lowercase hex/,
      );
    }
  });

  it("propagates transport errors so Temporal can retry", async () => {
    __setApiClientForDedupTests(buildApi({ throws: new Error("connection reset") }));
    await expect(lookupExistingAsset({ workspace_id: WS, sha256: SHA })).rejects.toThrow(
      /connection reset/,
    );
  });
});
