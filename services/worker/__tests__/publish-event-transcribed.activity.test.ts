/**
 * services/worker — publishAssetTranscribed activity tests (T-040).
 *
 * Uses an in-memory event bus (no NATS required) and asserts that
 * the activity validates inputs and publishes a payload that
 * matches `@vidgen/events`' `assetTranscribedSchema`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryBus, EventType, type EventBus } from "@vidgen/events";
import { publishAssetTranscribed } from "../light/activities/publish-event.js";
import { __setEventBusForTests } from "../light/activities/event-bus.js";

const WS = "ws_test";
const ASSET = "44444444-4444-4444-8444-444444444444";

let bus: EventBus;

beforeEach(() => {
  bus = createMemoryBus();
  __setEventBusForTests(bus);
});

afterEach(async () => {
  __setEventBusForTests(undefined);
  await bus.close();
});

describe("publishAssetTranscribed", () => {
  it("publishes a valid asset.transcribed event to the bus", async () => {
    const received: Array<Record<string, unknown>> = [];
    await bus.subscribe(EventType.AssetTranscribed, async (event) => {
      received.push(event as unknown as Record<string, unknown>);
    });

    await publishAssetTranscribed({
      workspace_id: WS,
      asset_id: ASSET,
      transcript_id: "tr-1",
      language: "en",
      model: "whisper.cpp/ggml-small",
      word_count: 42,
    });

    expect(received).toHaveLength(1);
    const payload = received[0]!;
    expect(payload["workspace_id"]).toBe(WS);
    expect(payload["asset_id"]).toBe(ASSET);
    expect(payload["transcript_id"]).toBe("tr-1");
    expect(payload["language"]).toBe("en");
    expect(payload["model"]).toBe("whisper.cpp/ggml-small");
    expect(payload["word_count"]).toBe(42);
    expect(typeof payload["emitted_at"]).toBe("string");
  });

  it("rejects missing workspace_id (arch §11)", async () => {
    await expect(
      publishAssetTranscribed({
        workspace_id: "",
        asset_id: ASSET,
        transcript_id: "tr-1",
        language: "en",
        model: "m",
        word_count: 1,
      }),
    ).rejects.toThrow(/workspace_id is required/);
  });

  it("rejects negative or non-integer word_count", async () => {
    for (const bad of [-1, 1.5, Number.NaN]) {
      await expect(
        publishAssetTranscribed({
          workspace_id: WS,
          asset_id: ASSET,
          transcript_id: "tr-1",
          language: "en",
          model: "m",
          word_count: bad,
        }),
      ).rejects.toThrow(/word_count must be a non-negative integer/);
    }
  });

  it("rejects missing transcript_id / language / model", async () => {
    await expect(
      publishAssetTranscribed({
        workspace_id: WS,
        asset_id: ASSET,
        transcript_id: "",
        language: "en",
        model: "m",
        word_count: 0,
      }),
    ).rejects.toThrow(/transcript_id is required/);
    await expect(
      publishAssetTranscribed({
        workspace_id: WS,
        asset_id: ASSET,
        transcript_id: "tr-1",
        language: "",
        model: "m",
        word_count: 0,
      }),
    ).rejects.toThrow(/language is required/);
    await expect(
      publishAssetTranscribed({
        workspace_id: WS,
        asset_id: ASSET,
        transcript_id: "tr-1",
        language: "en",
        model: "",
        word_count: 0,
      }),
    ).rejects.toThrow(/model is required/);
  });
});
