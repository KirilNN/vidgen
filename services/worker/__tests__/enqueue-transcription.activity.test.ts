/**
 * services/worker — enqueueTranscription activity tests (T-040).
 *
 * Pure unit tests that inject a stub Temporal starter via
 * __setTranscribeWorkflowStarterForTests. Verifies:
 *   1. calls the starter with the right workspace/asset/audio_uri.
 *   2. derives the workflow id from asset_id + quality.
 *   3. enforces workspace_id / asset_id / audio_uri inputs.
 *   4. propagates starter errors.
 */
import { afterEach, describe, expect, it } from "vitest";
import { enqueueTranscription } from "../light/activities/enqueue-transcription.js";
import {
  __setTranscribeWorkflowStarterForTests,
  modelSlugForWorkflowId,
  type TranscribeAssetWorkflowInput,
  type TranscribeAssetWorkflowHandle,
  type TranscribeWorkflowStarter,
} from "../light/activities/temporal-client.js";

const WS = "ws_test";
const ASSET = "33333333-3333-4333-8333-333333333333";
const AUDIO = `s3://media-derived/${WS}/${ASSET}/audio.wav`;

interface Recorder {
  calls: TranscribeAssetWorkflowInput[];
  starter: TranscribeWorkflowStarter;
}

function buildStarter(opts: { throws?: Error } = {}): Recorder {
  const calls: TranscribeAssetWorkflowInput[] = [];
  const starter: TranscribeWorkflowStarter = async (input) => {
    calls.push(input);
    if (opts.throws) throw opts.throws;
    const quality = input.quality ?? "default";
    const handle: TranscribeAssetWorkflowHandle = {
      workflowId: `transcribe-${input.asset_id}-${quality}`,
      runId: "run-1",
    };
    return handle;
  };
  return { calls, starter };
}

afterEach(() => {
  __setTranscribeWorkflowStarterForTests(undefined);
});

describe("enqueueTranscription", () => {
  it("starts the workflow with the right input + workflow id (default quality)", async () => {
    const rec = buildStarter();
    __setTranscribeWorkflowStarterForTests(rec.starter);

    const out = await enqueueTranscription({
      workspace_id: WS,
      asset_id: ASSET,
      audio_uri: AUDIO,
    });
    expect(out.enqueued).toBe(true);
    expect(out.workflow_id).toBe(`transcribe-${ASSET}-default`);
    expect(out.run_id).toBe("run-1");
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]).toEqual({
      workspace_id: WS,
      asset_id: ASSET,
      audio_uri: AUDIO,
      language: null,
      quality: null,
    });
  });

  it("forwards language + quality to the starter", async () => {
    const rec = buildStarter();
    __setTranscribeWorkflowStarterForTests(rec.starter);

    const out = await enqueueTranscription({
      workspace_id: WS,
      asset_id: ASSET,
      audio_uri: AUDIO,
      language: "es",
      quality: "max",
    });
    expect(out.workflow_id).toBe(`transcribe-${ASSET}-max`);
    expect(rec.calls[0]!.language).toBe("es");
    expect(rec.calls[0]!.quality).toBe("max");
  });

  it("rejects missing workspace_id (arch §11)", async () => {
    __setTranscribeWorkflowStarterForTests(buildStarter().starter);
    await expect(
      enqueueTranscription({ workspace_id: "", asset_id: ASSET, audio_uri: AUDIO }),
    ).rejects.toThrow(/workspace_id is required/);
  });

  it("rejects missing asset_id or audio_uri", async () => {
    __setTranscribeWorkflowStarterForTests(buildStarter().starter);
    await expect(
      enqueueTranscription({ workspace_id: WS, asset_id: "", audio_uri: AUDIO }),
    ).rejects.toThrow(/asset_id and audio_uri are required/);
    await expect(
      enqueueTranscription({ workspace_id: WS, asset_id: ASSET, audio_uri: "" }),
    ).rejects.toThrow(/asset_id and audio_uri are required/);
  });

  it("propagates starter errors", async () => {
    __setTranscribeWorkflowStarterForTests(
      buildStarter({ throws: new Error("temporal down") }).starter,
    );
    await expect(
      enqueueTranscription({ workspace_id: WS, asset_id: ASSET, audio_uri: AUDIO }),
    ).rejects.toThrow(/temporal down/);
  });
});

describe("modelSlugForWorkflowId", () => {
  it("replaces unsafe characters with hyphens", () => {
    expect(modelSlugForWorkflowId("whisper.cpp/ggml-small")).toBe("whisper.cpp-ggml-small");
    expect(modelSlugForWorkflowId("whisperx/large-v3")).toBe("whisperx-large-v3");
  });
  it("leaves already-safe slugs alone", () => {
    expect(modelSlugForWorkflowId("ggml-small")).toBe("ggml-small");
  });
});
