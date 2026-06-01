/**
 * services/worker — WhisperX GPU runWhisper adapter tests (T-042).
 *
 * Network-free unit tests. The HTTP transport is replaced with a
 * stub so we never spin up the real Python service; the storage
 * client is an in-memory map so we never hit MinIO. Both seams are
 * the canonical injection points exported by the adapter
 * (`__setStorageClientForTests` / `__setHttpClientForTests`).
 *
 * Covered acceptance criteria for T-042:
 *   - `workspace_id` validation (multi-tenant rule, arch §11).
 *   - `audio_uri` validation + s3:// parsing.
 *   - Audio bytes are streamed straight into the multipart upload.
 *   - Quality preset → WhisperX model size mapping; explicit
 *     `model` wins; `diarize=false` is forwarded as the literal
 *     string `"false"` so FastAPI's Form parser sees it correctly.
 *   - Response translation: segments / words / speaker / confidence
 *     all clamp + pass through, including the diarisation null
 *     fallback.
 *   - HTTP error path surfaces a useful message instead of a
 *     mystery `undefined`.
 *   - `model` / `model_sha256` are echoed straight from the Python
 *     response so T-040's `(asset_id, model)` dedup key works
 *     across both backends.
 */
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __setHttpClientForTests,
  __setStorageClientForTests,
  runWhisper,
  type WhisperxHttpClient,
  type WhisperxHttpRequest,
} from "../ai-gpu/activities/whisper.js";
import { parseS3Uri, type StorageClient } from "../shared/storage.js";

// --- shared fixtures ------------------------------------------------------

const WS = "ws_test";
const ASSET = "ab000000-0000-0000-0000-000000000001";
const AUDIO_URI = "s3://media-derived/audio/ab000000.wav";

function buildMemoryStorage(bytes = Buffer.from("RIFF.fake.WAV.bytes")): StorageClient {
  return {
    async head(uri) {
      const parsed = parseS3Uri(uri);
      return {
        bucket: parsed.bucket,
        key: parsed.key,
        size: bytes.length,
        contentType: "audio/wav",
        etag: undefined,
      };
    },
    async getStream() {
      return Readable.from(bytes);
    },
    async putStream() {
      throw new Error("not implemented in test");
    },
    async copy() {
      throw new Error("not implemented in test");
    },
    async delete() {
      throw new Error("not implemented in test");
    },
  };
}

interface CapturedCall {
  req: WhisperxHttpRequest;
  audioBytes: Buffer;
}

function captureClient(response: { status: number; body: string }): {
  client: WhisperxHttpClient;
  captured: CapturedCall[];
} {
  const captured: CapturedCall[] = [];
  const client: WhisperxHttpClient = async (req) => {
    // Drain the stream up-front so the test can assert on the bytes
    // the adapter actually forwarded.
    const chunks: Buffer[] = [];
    for await (const c of req.audio) {
      chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    }
    captured.push({ req, audioBytes: Buffer.concat(chunks) });
    return response;
  };
  return { client, captured };
}

const HAPPY_RESPONSE = {
  model: "whisperx/large-v3",
  model_sha256: "deadbeef-deadbeef-deadbeef-deadbeef",
  language: "en",
  duration_ms: 5200,
  segments: [
    {
      start_ms: 0,
      end_ms: 2600,
      text: "Hello world",
      confidence: 0.97,
      speaker: "SPEAKER_00",
      words: [
        { start_ms: 0, end_ms: 480, text: "Hello" },
        { start_ms: 480, end_ms: 960, text: "world" },
      ],
    },
    {
      start_ms: 2600,
      end_ms: 5200,
      text: "How are you",
      confidence: 0.95,
      speaker: "SPEAKER_01",
      words: [{ start_ms: 2600, end_ms: 5200, text: "How are you" }],
    },
  ],
};

beforeEach(() => {
  // Always start from a clean slate so the env override in one test
  // can't leak into the next.
  delete process.env["WHISPERX_URL"];
  delete process.env["WHISPERX_MODEL"];
  delete process.env["WHISPERX_DRAFT_MODEL"];
  delete process.env["WHISPERX_STANDARD_MODEL"];
});

afterEach(() => {
  __setHttpClientForTests(undefined);
  __setStorageClientForTests(undefined);
  delete process.env["WHISPERX_URL"];
  delete process.env["WHISPERX_MODEL"];
  delete process.env["WHISPERX_DRAFT_MODEL"];
  delete process.env["WHISPERX_STANDARD_MODEL"];
});

// --- tests ---------------------------------------------------------------

describe("runWhisper (ai-gpu / WhisperX adapter)", () => {
  it("rejects empty workspace_id", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client } = captureClient({ status: 200, body: JSON.stringify(HAPPY_RESPONSE) });
    __setHttpClientForTests(client);

    await expect(runWhisper({ workspace_id: "", audio_uri: AUDIO_URI })).rejects.toThrow(
      /workspace_id is required/,
    );
  });

  it("rejects missing audio_uri", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client } = captureClient({ status: 200, body: JSON.stringify(HAPPY_RESPONSE) });
    __setHttpClientForTests(client);

    await expect(runWhisper({ workspace_id: WS, audio_uri: "" })).rejects.toThrow(
      /audio_uri is required/,
    );
  });

  it("rejects malformed s3 URIs (delegates to parseS3Uri)", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client } = captureClient({ status: 200, body: JSON.stringify(HAPPY_RESPONSE) });
    __setHttpClientForTests(client);

    await expect(runWhisper({ workspace_id: WS, audio_uri: "not-an-s3-uri" })).rejects.toThrow();
  });

  it("forwards the audio bytes, model, and diarize flag in the multipart upload", async () => {
    const bytes = Buffer.from("RIFFfake-audio-payload", "utf8");
    __setStorageClientForTests(buildMemoryStorage(bytes));
    const { client, captured } = captureClient({
      status: 200,
      body: JSON.stringify(HAPPY_RESPONSE),
    });
    __setHttpClientForTests(client);

    process.env["WHISPERX_URL"] = "http://wx.test:8000";

    await runWhisper({
      workspace_id: WS,
      asset_id: ASSET,
      audio_uri: AUDIO_URI,
      language: "en",
      quality: "max",
      model: "large-v3",
      diarize: false,
    });

    expect(captured).toHaveLength(1);
    const c = captured[0]!;
    expect(c.req.url).toBe("http://wx.test:8000/transcribe");
    expect(c.audioBytes).toEqual(bytes);
    expect(c.req.audioContentType).toBe("audio/wav");
    expect(c.req.fields).toEqual({
      language: "en",
      model: "large-v3",
      diarize: "false",
    });
    // asset_id contributes to the filename so the WhisperX logs are
    // useful, but it must be sanitised — no path separators.
    expect(c.req.audioFilename).not.toContain("/");
    expect(c.req.audioFilename).toMatch(/^[a-zA-Z0-9_.-]+$/);
  });

  it("maps quality presets to the right model when no explicit model is set", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client, captured } = captureClient({
      status: 200,
      body: JSON.stringify(HAPPY_RESPONSE),
    });
    __setHttpClientForTests(client);

    process.env["WHISPERX_DRAFT_MODEL"] = "small";
    process.env["WHISPERX_STANDARD_MODEL"] = "medium";
    process.env["WHISPERX_MODEL"] = "large-v3";

    await runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI, quality: "draft" });
    await runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI, quality: "standard" });
    await runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI, quality: "max" });
    await runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI }); // defaults to max

    expect(captured.map((c) => c.req.fields["model"])).toEqual([
      "small",
      "medium",
      "large-v3",
      "large-v3",
    ]);
  });

  it("defaults diarize to true when the caller doesn't pass it", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client, captured } = captureClient({
      status: 200,
      body: JSON.stringify(HAPPY_RESPONSE),
    });
    __setHttpClientForTests(client);

    await runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI });

    expect(captured[0]!.req.fields["diarize"]).toBe("true");
  });

  it("translates the response into RunWhisperResult and preserves speaker labels", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client } = captureClient({ status: 200, body: JSON.stringify(HAPPY_RESPONSE) });
    __setHttpClientForTests(client);

    const result = await runWhisper({
      workspace_id: WS,
      asset_id: ASSET,
      audio_uri: AUDIO_URI,
    });

    expect(result.workspace_id).toBe(WS);
    expect(result.asset_id).toBe(ASSET);
    expect(result.model).toBe("whisperx/large-v3");
    expect(result.model_sha256).toBe("deadbeef-deadbeef-deadbeef-deadbeef");
    expect(result.language).toBe("en");
    expect(result.duration_ms).toBe(5200);
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0]!.speaker).toBe("SPEAKER_00");
    expect(result.segments[1]!.speaker).toBe("SPEAKER_01");
    expect(result.segments[0]!.confidence).toBeCloseTo(0.97, 4);
    expect(result.segments[0]!.words).toEqual([
      { start_ms: 0, end_ms: 480, text: "Hello" },
      { start_ms: 480, end_ms: 960, text: "world" },
    ]);
  });

  it("nulls out speaker when diarisation was off (empty string from server)", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const noDiarize = {
      ...HAPPY_RESPONSE,
      segments: HAPPY_RESPONSE.segments.map((s) => ({ ...s, speaker: null })),
    };
    const { client } = captureClient({ status: 200, body: JSON.stringify(noDiarize) });
    __setHttpClientForTests(client);

    const result = await runWhisper({
      workspace_id: WS,
      audio_uri: AUDIO_URI,
      diarize: false,
    });

    for (const seg of result.segments) {
      expect(seg.speaker).toBeNull();
    }
  });

  it("clamps confidence into [0, 1] and nulls non-finite values", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const weird = {
      ...HAPPY_RESPONSE,
      segments: [
        { ...HAPPY_RESPONSE.segments[0]!, confidence: 1.5 },
        { ...HAPPY_RESPONSE.segments[1]!, confidence: Number.NaN },
      ],
    };
    const { client } = captureClient({ status: 200, body: JSON.stringify(weird) });
    __setHttpClientForTests(client);

    const result = await runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI });

    expect(result.segments[0]!.confidence).toBe(1);
    expect(result.segments[1]!.confidence).toBeNull();
  });

  it("surfaces non-2xx responses with the status code", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client } = captureClient({ status: 503, body: "whisperx warming up" });
    __setHttpClientForTests(client);

    await expect(runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI })).rejects.toThrow(
      /HTTP 503/,
    );
  });

  it("surfaces non-JSON responses with a useful message", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client } = captureClient({ status: 200, body: "<html>oops</html>" });
    __setHttpClientForTests(client);

    await expect(runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI })).rejects.toThrow(
      /non-JSON/,
    );
  });

  it("rejects responses with missing required fields", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const { client } = captureClient({
      status: 200,
      body: JSON.stringify({ model: "whisperx/x", segments: [] }),
    });
    __setHttpClientForTests(client);

    await expect(runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI })).rejects.toThrow(
      /missing required fields/,
    );
  });

  it("rejects malformed segments (end_ms < start_ms)", async () => {
    __setStorageClientForTests(buildMemoryStorage());
    const bad = {
      ...HAPPY_RESPONSE,
      segments: [
        { start_ms: 200, end_ms: 100, text: "oops", confidence: 0.5, speaker: null, words: [] },
      ],
    };
    const { client } = captureClient({ status: 200, body: JSON.stringify(bad) });
    __setHttpClientForTests(client);

    await expect(runWhisper({ workspace_id: WS, audio_uri: AUDIO_URI })).rejects.toThrow(
      /end_ms < start_ms/,
    );
  });
});
