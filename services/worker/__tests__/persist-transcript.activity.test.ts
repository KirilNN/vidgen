/**
 * services/worker — persistTranscript activity tests (T-040).
 *
 * Pure unit tests with a recorder API client. Verifies:
 *   1. forwards the segments + words payload verbatim (incl. mapping
 *      to wire field names).
 *   2. surfaces the API's `deduped` flag and `word_count`.
 *   3. enforces workspace_id / asset_id / language / model inputs.
 *   4. propagates transport errors.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  __setApiClientForPersistTranscriptTests,
  persistTranscript,
  type PersistTranscriptInput,
} from "../light/activities/persist-transcript.js";
import type {
  InternalApiClient,
  PostTranscriptInput,
  PostTranscriptResult,
} from "../light/activities/api-client.js";

const WS = "ws_test";
const ASSET = "22222222-2222-4222-8222-222222222222";

interface Recorder extends InternalApiClient {
  posts: PostTranscriptInput[];
}

function buildApi(opts: { result?: PostTranscriptResult; throws?: Error } = {}): Recorder {
  const posts: PostTranscriptInput[] = [];
  return {
    posts,
    async postAsset() {
      throw new Error("postAsset must not be called in persistTranscript tests");
    },
    async postRendition() {
      throw new Error("postRendition must not be called in persistTranscript tests");
    },
    async lookupAssetBySha256() {
      throw new Error("lookupAssetBySha256 must not be called in persistTranscript tests");
    },
    async getAudioRendition() {
      throw new Error("getAudioRendition must not be called in persistTranscript tests");
    },
    async postTranscript(input) {
      posts.push(input);
      if (opts.throws) throw opts.throws;
      return (
        opts.result ?? {
          transcript_id: "tr-1",
          asset_id: input.asset_id,
          workspace_id: input.workspace_id,
          language: input.language,
          model: input.model,
          version: 1,
          word_count: input.segments.reduce((n, s) => n + s.words.length, 0),
          deduped: false,
          created_at: "2024-01-01T00:00:00.000Z",
        }
      );
    },
  };
}

function validInput(): PersistTranscriptInput {
  return {
    workspace_id: WS,
    asset_id: ASSET,
    language: "en",
    model: "whisper.cpp/ggml-small",
    segments: [
      {
        start_ms: 0,
        end_ms: 1000,
        text: "Hello.",
        confidence: 0.8,
        speaker: null,
        words: [
          { start_ms: 0, end_ms: 500, text: "Hello" },
          { start_ms: 500, end_ms: 1000, text: "." },
        ],
      },
    ],
  };
}

afterEach(() => {
  __setApiClientForPersistTranscriptTests(undefined);
});

describe("persistTranscript", () => {
  it("forwards the wire payload and surfaces the API's response", async () => {
    const api = buildApi();
    __setApiClientForPersistTranscriptTests(api);

    const out = await persistTranscript(validInput());
    expect(api.posts).toHaveLength(1);
    const wire = api.posts[0]!;
    expect(wire.workspace_id).toBe(WS);
    expect(wire.asset_id).toBe(ASSET);
    expect(wire.language).toBe("en");
    expect(wire.model).toBe("whisper.cpp/ggml-small");
    expect(wire.segments).toHaveLength(1);
    expect(wire.segments[0]!.text).toBe("Hello.");
    expect(wire.segments[0]!.speaker).toBeNull();
    expect(wire.segments[0]!.words).toEqual([
      { start_ms: 0, end_ms: 500, text: "Hello" },
      { start_ms: 500, end_ms: 1000, text: "." },
    ]);
    expect(out.word_count).toBe(2);
    expect(out.deduped).toBe(false);
    expect(out.transcript_id).toBe("tr-1");
  });

  it("surfaces deduped=true and pre-existing word_count from the API", async () => {
    const api = buildApi({
      result: {
        transcript_id: "tr-prev",
        asset_id: ASSET,
        workspace_id: WS,
        language: "en",
        model: "whisper.cpp/ggml-small",
        version: 1,
        word_count: 99,
        deduped: true,
        created_at: "2024-01-01T00:00:00.000Z",
      },
    });
    __setApiClientForPersistTranscriptTests(api);

    const out = await persistTranscript(validInput());
    expect(out.deduped).toBe(true);
    expect(out.transcript_id).toBe("tr-prev");
    expect(out.word_count).toBe(99);
  });

  it("rejects missing workspace_id (arch §11)", async () => {
    __setApiClientForPersistTranscriptTests(buildApi());
    await expect(persistTranscript({ ...validInput(), workspace_id: "" })).rejects.toThrow(
      /workspace_id is required/,
    );
  });

  it("rejects malformed asset_id", async () => {
    __setApiClientForPersistTranscriptTests(buildApi());
    await expect(persistTranscript({ ...validInput(), asset_id: "not-a-uuid" })).rejects.toThrow(
      /asset_id missing or not a UUID/,
    );
  });

  it("rejects missing language and missing model", async () => {
    __setApiClientForPersistTranscriptTests(buildApi());
    await expect(persistTranscript({ ...validInput(), language: "" })).rejects.toThrow(
      /language is required/,
    );
    await expect(persistTranscript({ ...validInput(), model: "" })).rejects.toThrow(
      /model is required/,
    );
  });

  it("propagates transport errors", async () => {
    __setApiClientForPersistTranscriptTests(buildApi({ throws: new Error("ECONNRESET") }));
    await expect(persistTranscript(validInput())).rejects.toThrow(/ECONNRESET/);
  });
});
