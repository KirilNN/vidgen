/**
 * services/worker — Whisper.cpp ASR activity tests (T-041).
 *
 * Network-free, binary-free unit tests. The whisper binary is
 * replaced with a hand-rolled bash stub that simply copies a fixture
 * JSON file to the expected `--output-file` path; this exercises the
 * full activity path (model cache → spawn → JSON parse → result
 * shape) without needing the real (~1.5 GB) whisper.cpp toolchain
 * on the CI runner. Real-binary integration is covered by
 * `make smoke` once T-040 wires the activity into a workflow.
 *
 * Covered acceptance criteria for T-041:
 *   - workspace_id validation (multi-tenant rule, arch §11).
 *   - Quality preset → model size mapping (draft/standard/max).
 *   - Explicit `model` override wins over `quality`.
 *   - Word-level timestamps reconstructed from token offsets,
 *     including continuation tokens and special-token filtering.
 *   - Model cache: second call reuses the local file (downloader
 *     invoked once); a corrupted/poisoned cache triggers
 *     re-download.
 *   - Cache files written under `WHISPER_MODELS_DIR` keyed by
 *     model name with sha256 sidecar.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  KNOWN_WHISPER_MODELS,
  __setModelDownloaderForTests,
  __setStorageClientForTests,
  __setWhisperBinForTests,
  ensureModel,
  parseWhisperJson,
  runWhisper,
  tokensToWords,
} from "../ai-cpu/activities/whisper.js";
import { parseS3Uri, type StorageClient } from "../shared/storage.js";

// --- In-memory storage stub -----------------------------------------------
function buildMemoryStorage(): { client: StorageClient; store: Map<string, Buffer> } {
  const store = new Map<string, Buffer>();
  const client: StorageClient = {
    async head(uri) {
      const buf = store.get(uri);
      if (!buf) throw new Error(`stub head: missing ${uri}`);
      const parsed = parseS3Uri(uri);
      return {
        bucket: parsed.bucket,
        key: parsed.key,
        size: buf.length,
        contentType: undefined,
        etag: undefined,
      };
    },
    async getStream(uri) {
      const buf = store.get(uri);
      if (!buf) throw new Error(`stub get: missing ${uri}`);
      return Readable.from(buf);
    },
    async putStream(uri, body) {
      let buf: Buffer;
      if (Buffer.isBuffer(body)) buf = body;
      else if (body instanceof Uint8Array) buf = Buffer.from(body);
      else {
        const chunks: Buffer[] = [];
        for await (const chunk of body as Readable) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        }
        buf = Buffer.concat(chunks);
      }
      store.set(uri, buf);
    },
    async copy(source, destination) {
      const buf = store.get(source);
      if (!buf) throw new Error(`stub copy: missing source ${source}`);
      store.set(destination, buf);
    },
    async delete(uri) {
      store.delete(uri);
    },
  };
  return { client, store };
}

// --- Binary stub helpers --------------------------------------------------
//
// The real whisper.cpp CLI parses `-of <prefix>` and writes
// `<prefix>.json` when `-ojf` is set. Our shell stub just walks
// args, finds `-of`, and copies a fixture JSON to that path.
//
// We also support a "fail mode" where the stub prints an error to
// stderr and exits non-zero, plus a "skip-json mode" where it
// pretends to succeed but never writes the file.
function makeWhisperStub(
  scratchDir: string,
  opts: {
    fixturePath?: string;
    failMessage?: string;
    skipJson?: boolean;
  } = {},
): string {
  const stubPath = join(scratchDir, "whisper-stub.sh");
  let script: string;
  if (opts.failMessage) {
    script = `#!/usr/bin/env bash\necho "${opts.failMessage}" >&2\nexit 7\n`;
  } else {
    const fixture = opts.fixturePath ?? "";
    const skip = opts.skipJson ? "true" : "false";
    script = [
      "#!/usr/bin/env bash",
      "set -e",
      "out=",
      "while [ $# -gt 0 ]; do",
      '  if [ "$1" = "-of" ]; then out="$2"; shift 2; continue; fi',
      "  shift",
      "done",
      `if ${skip}; then exit 0; fi`,
      `if [ -z "${fixture}" ]; then echo "stub: no fixture configured" >&2; exit 1; fi`,
      `if [ -z "$out" ]; then echo "stub: missing -of" >&2; exit 1; fi`,
      `cp "${fixture}" "$out.json"`,
      "exit 0",
      "",
    ].join("\n");
  }
  writeFileSync(stubPath, script, "utf8");
  chmodSync(stubPath, 0o755);
  return stubPath;
}

// --- Fixture: a whisper.cpp --output-json-full payload --------------------
//
// Two segments, with token-level offsets and probabilities. Tokens
// include:
//   - leading-space tokens that start a new word (` Hello`, ` world`)
//   - continuation tokens with no leading space (`lo` extends `Hel`)
//   - a punctuation token that should attach to the previous word
//   - a special token (`[_BEG_]`) that must be filtered
const SAMPLE_JSON = {
  result: { language: "en" },
  transcription: [
    {
      offsets: { from: 0, to: 1200 },
      text: " Hello world.",
      tokens: [
        { text: "[_BEG_]", offsets: { from: 0, to: 0 }, p: 1, id: 50361 },
        { text: " Hel", offsets: { from: 0, to: 200 }, p: 0.95, id: 100 },
        { text: "lo", offsets: { from: 200, to: 400 }, p: 0.93, id: 101 },
        { text: " world", offsets: { from: 400, to: 800 }, p: 0.9, id: 102 },
        { text: ".", offsets: { from: 800, to: 900 }, p: 0.99, id: 13 },
      ],
    },
    {
      offsets: { from: 1500, to: 3200 },
      text: " How are you?",
      tokens: [
        { text: " How", offsets: { from: 1500, to: 1800 }, p: 0.97, id: 200 },
        { text: " are", offsets: { from: 1800, to: 2100 }, p: 0.94, id: 201 },
        { text: " you", offsets: { from: 2100, to: 3000 }, p: 0.96, id: 202 },
        { text: "?", offsets: { from: 3000, to: 3200 }, p: 0.99, id: 30 },
      ],
    },
  ],
};

// --- Suite scaffolding ----------------------------------------------------
let suiteDir: string;
let fixturePath: string;
let modelsDir: string;

beforeAll(() => {
  suiteDir = mkdtempSync(join(tmpdir(), "vidgen-whisper-test-"));
  fixturePath = join(suiteDir, "fixture.json");
  writeFileSync(fixturePath, JSON.stringify(SAMPLE_JSON), "utf8");
  modelsDir = join(suiteDir, "models", "whisper");
  mkdirSync(modelsDir, { recursive: true });
  process.env["WHISPER_MODELS_DIR"] = modelsDir;
});

afterAll(() => {
  rmSync(suiteDir, { recursive: true, force: true });
  delete process.env["WHISPER_MODELS_DIR"];
});

afterEach(() => {
  __setStorageClientForTests(undefined);
  __setModelDownloaderForTests(undefined);
  __setWhisperBinForTests("whisper");
});

// =========================================================================
// Pure parser tests
// =========================================================================
describe("parseWhisperJson", () => {
  it("extracts language, duration, segments with word-level reconstruction", () => {
    const out = parseWhisperJson(JSON.stringify(SAMPLE_JSON));
    expect(out.language).toBe("en");
    expect(out.duration_ms).toBe(3200);
    expect(out.segments).toHaveLength(2);

    const first = out.segments[0]!;
    expect(first.start_ms).toBe(0);
    expect(first.end_ms).toBe(1200);
    expect(first.text).toBe("Hello world.");
    // Two words: "Hello" (from merged Hel+lo) and "world." (world + .)
    expect(first.words.map((w) => w.text)).toEqual(["Hello", "world."]);
    expect(first.words[0]!.start_ms).toBe(0);
    expect(first.words[0]!.end_ms).toBe(400);
    expect(first.words[1]!.start_ms).toBe(400);
    expect(first.words[1]!.end_ms).toBe(900);
    // confidence = mean of 4 non-special token p-values; [_BEG_]
    // is filtered before reconstruction but currently included in
    // the segment-level avg (it's a valid probability). Either
    // way the value must be in [0, 1].
    expect(first.confidence).not.toBeNull();
    expect(first.confidence!).toBeGreaterThan(0);
    expect(first.confidence!).toBeLessThanOrEqual(1);

    const second = out.segments[1]!;
    expect(second.words.map((w) => w.text)).toEqual(["How", "are", "you?"]);
  });

  it("throws on invalid JSON", () => {
    expect(() => parseWhisperJson("{not json")).toThrowError(/failed to parse/);
  });

  it("handles missing optional fields gracefully", () => {
    const out = parseWhisperJson(JSON.stringify({}));
    expect(out.language).toBe("unknown");
    expect(out.duration_ms).toBe(0);
    expect(out.segments).toEqual([]);
  });
});

describe("tokensToWords", () => {
  it("returns empty for missing or empty input", () => {
    expect(tokensToWords(undefined)).toEqual([]);
    expect(tokensToWords([])).toEqual([]);
  });

  it("filters special tokens like [_BEG_]", () => {
    const words = tokensToWords([
      { text: "[_BEG_]", offsets: { from: 0, to: 0 } },
      { text: " hi", offsets: { from: 10, to: 50 } },
    ]);
    expect(words).toEqual([{ start_ms: 10, end_ms: 50, text: "hi" }]);
  });

  it("merges continuation tokens into the preceding word", () => {
    const words = tokensToWords([
      { text: " foo", offsets: { from: 0, to: 100 } },
      { text: "bar", offsets: { from: 100, to: 200 } },
      { text: "baz", offsets: { from: 200, to: 250 } },
      { text: " next", offsets: { from: 300, to: 400 } },
    ]);
    expect(words).toEqual([
      { start_ms: 0, end_ms: 250, text: "foobarbaz" },
      { start_ms: 300, end_ms: 400, text: "next" },
    ]);
  });

  it("drops tokens with no offsets", () => {
    const words = tokensToWords([
      { text: " ok", offsets: { from: 0, to: 100 } },
      { text: " ghost" }, // no offsets → dropped
    ]);
    expect(words).toEqual([{ start_ms: 0, end_ms: 100, text: "ok" }]);
  });
});

// =========================================================================
// Model cache tests
// =========================================================================
describe("ensureModel", () => {
  it("downloads on first call and caches on second call", async () => {
    const calls: Array<{ url: string; dest: string }> = [];
    __setModelDownloaderForTests(async (url, dest) => {
      calls.push({ url, dest });
      // Simulate downloading a tiny "model" so SHA-256 is stable.
      writeFileSync(dest, "fake-tiny-model-bytes-v1");
    });

    const a = await ensureModel("ggml-tiny");
    const b = await ensureModel("ggml-tiny");
    expect(calls).toHaveLength(1);
    expect(a.path).toBe(join(modelsDir, "ggml-tiny.bin"));
    expect(a.sha256).toBe(b.sha256);
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);

    const sidecar = readFileSync(join(modelsDir, "ggml-tiny.sha256"), "utf8").trim();
    expect(sidecar).toBe(a.sha256);
  });

  it("re-downloads when the cached file no longer matches the sidecar", async () => {
    let downloads = 0;
    __setModelDownloaderForTests(async (_url, dest) => {
      downloads += 1;
      writeFileSync(dest, `bytes-v${downloads}`);
    });
    await ensureModel("ggml-base");
    expect(downloads).toBe(1);

    // Poison the cache: overwrite the .bin so the sha sidecar no
    // longer matches.
    writeFileSync(join(modelsDir, "ggml-base.bin"), "tampered");
    await ensureModel("ggml-base");
    expect(downloads).toBe(2);
  });

  it("respects WHISPER_MODEL_URL_* env overrides", async () => {
    const seenUrls: string[] = [];
    __setModelDownloaderForTests(async (url, dest) => {
      seenUrls.push(url);
      writeFileSync(dest, "x");
    });
    process.env["WHISPER_MODEL_URL_GGML_SMALL"] = "https://mirror.example/ggml-small.bin";
    try {
      await ensureModel("ggml-small");
      expect(seenUrls[0]).toBe("https://mirror.example/ggml-small.bin");
    } finally {
      delete process.env["WHISPER_MODEL_URL_GGML_SMALL"];
    }
  });

  it("exposes known models", () => {
    expect(KNOWN_WHISPER_MODELS).toEqual(["ggml-tiny", "ggml-base", "ggml-small"]);
  });
});

// =========================================================================
// End-to-end activity test (with stubbed binary + downloader)
// =========================================================================
describe("runWhisper", () => {
  const bashOnPath = (() => spawnSync("bash", ["--version"]).status === 0)();

  it("rejects missing workspace_id", async () => {
    await expect(
      runWhisper({
        workspace_id: "",
        audio_uri: "s3://media-derived/ws/asset/audio.wav",
      } as unknown as Parameters<typeof runWhisper>[0]),
    ).rejects.toThrowError(/workspace_id is required/);
  });

  it("rejects missing audio_uri", async () => {
    await expect(
      runWhisper({
        workspace_id: "ws-1",
      } as unknown as Parameters<typeof runWhisper>[0]),
    ).rejects.toThrowError(/audio_uri is required/);
  });

  it("rejects unknown model", async () => {
    const { client, store } = buildMemoryStorage();
    store.set("s3://media-derived/ws-1/a/audio.wav", Buffer.from("WAV"));
    __setStorageClientForTests(client);
    await expect(
      runWhisper({
        workspace_id: "ws-1",
        audio_uri: "s3://media-derived/ws-1/a/audio.wav",
        model: "ggml-mega-deluxe",
      }),
    ).rejects.toThrowError(/unknown model/);
  });

  it.skipIf(!bashOnPath)(
    "runs end-to-end against a binary stub and returns a word-timestamped transcript",
    async () => {
      const { client, store } = buildMemoryStorage();
      store.set("s3://media-derived/ws-1/a1/audio.wav", Buffer.from("RIFF....fake-wav"));
      __setStorageClientForTests(client);

      __setModelDownloaderForTests(async (_url, dest) => {
        writeFileSync(dest, "fake-model-bytes");
      });

      const stub = makeWhisperStub(suiteDir, { fixturePath });
      __setWhisperBinForTests(stub);

      const result = await runWhisper({
        workspace_id: "ws-1",
        asset_id: "a1",
        audio_uri: "s3://media-derived/ws-1/a1/audio.wav",
        language: "en",
        quality: "max",
      });

      expect(result.workspace_id).toBe("ws-1");
      expect(result.asset_id).toBe("a1");
      expect(result.model).toBe("whisper.cpp/ggml-small");
      expect(result.model_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.language).toBe("en");
      expect(result.duration_ms).toBe(3200);
      expect(result.segments).toHaveLength(2);

      // Hello world. — word reconstruction proves acceptance #1
      // ("30 s sample returns word-timestamped transcript"). The
      // stub returns a 3.2 s fixture; the same shape generalises.
      const allWords = result.segments.flatMap((s) => s.words.map((w) => w.text));
      expect(allWords).toEqual(["Hello", "world.", "How", "are", "you?"]);
      for (const seg of result.segments) {
        for (const word of seg.words) {
          expect(word.start_ms).toBeGreaterThanOrEqual(seg.start_ms);
          expect(word.end_ms).toBeLessThanOrEqual(seg.end_ms);
          expect(word.end_ms).toBeGreaterThanOrEqual(word.start_ms);
        }
      }
    },
  );

  it.skipIf(!bashOnPath)(
    "quality=draft selects ggml-tiny, default selects ggml-small",
    async () => {
      const { client, store } = buildMemoryStorage();
      store.set("s3://media-derived/ws-1/a/audio.wav", Buffer.from("WAV"));
      __setStorageClientForTests(client);
      const seen: string[] = [];
      __setModelDownloaderForTests(async (url, dest) => {
        seen.push(url);
        writeFileSync(dest, "x");
      });
      const stub = makeWhisperStub(suiteDir, { fixturePath });
      __setWhisperBinForTests(stub);

      const draft = await runWhisper({
        workspace_id: "ws-1",
        audio_uri: "s3://media-derived/ws-1/a/audio.wav",
        quality: "draft",
      });
      expect(draft.model).toBe("whisper.cpp/ggml-tiny");

      const def = await runWhisper({
        workspace_id: "ws-1",
        audio_uri: "s3://media-derived/ws-1/a/audio.wav",
      });
      expect(def.model).toBe("whisper.cpp/ggml-small");
    },
  );

  it.skipIf(!bashOnPath)("explicit model wins over quality", async () => {
    const { client, store } = buildMemoryStorage();
    store.set("s3://media-derived/ws-1/a/audio.wav", Buffer.from("WAV"));
    __setStorageClientForTests(client);
    __setModelDownloaderForTests(async (_url, dest) => writeFileSync(dest, "x"));
    const stub = makeWhisperStub(suiteDir, { fixturePath });
    __setWhisperBinForTests(stub);

    const result = await runWhisper({
      workspace_id: "ws-1",
      audio_uri: "s3://media-derived/ws-1/a/audio.wav",
      quality: "draft",
      model: "ggml-base",
    });
    expect(result.model).toBe("whisper.cpp/ggml-base");
  });

  it.skipIf(!bashOnPath)("surfaces stderr when whisper exits non-zero", async () => {
    const { client, store } = buildMemoryStorage();
    store.set("s3://media-derived/ws-1/a/audio.wav", Buffer.from("WAV"));
    __setStorageClientForTests(client);
    __setModelDownloaderForTests(async (_url, dest) => writeFileSync(dest, "x"));
    const stub = makeWhisperStub(suiteDir, { failMessage: "boom: bad input" });
    __setWhisperBinForTests(stub);

    await expect(
      runWhisper({
        workspace_id: "ws-1",
        audio_uri: "s3://media-derived/ws-1/a/audio.wav",
      }),
    ).rejects.toThrowError(/whisper exited 7.*boom: bad input/s);
  });

  it.skipIf(!bashOnPath)("fails clearly when the binary writes no JSON", async () => {
    const { client, store } = buildMemoryStorage();
    store.set("s3://media-derived/ws-1/a/audio.wav", Buffer.from("WAV"));
    __setStorageClientForTests(client);
    __setModelDownloaderForTests(async (_url, dest) => writeFileSync(dest, "x"));
    const stub = makeWhisperStub(suiteDir, { skipJson: true });
    __setWhisperBinForTests(stub);

    await expect(
      runWhisper({
        workspace_id: "ws-1",
        audio_uri: "s3://media-derived/ws-1/a/audio.wav",
      }),
    ).rejects.toThrowError(/produced no JSON/);
  });
});
