/**
 * services/api — /internal/tus/* + /internal/{assets,renditions} tests
 * (T-030/31).
 *
 * Mocks the db client + repo modules + the temporal client. Verifies:
 *
 *   - pre-create rejects missing/invalid workspaceId, missing or
 *     bad authToken, missing filename, unsupported mime, missing
 *     membership.
 *   - pre-create accepts a valid request and echoes safe metadata
 *     back to tusd.
 *   - post-finish triggers a workflow start with the correct
 *     workflowId convention (`ingest-{asset_id}`).
 *   - internal/assets + internal/renditions reject missing/invalid
 *     HMAC tokens and accept a valid one.
 *
 * Same mocking style as server.test.ts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env["NODE_ENV"] = "test";
process.env["CONFIG_SKIP_DOTENV"] = "1";
process.env["APP_SECRET"] = "x".repeat(32);
process.env["POSTGRES_HOST"] = "localhost";
process.env["POSTGRES_PORT"] = "5432";
process.env["POSTGRES_USER"] = "app";
process.env["POSTGRES_PASSWORD"] = "dev-only";
process.env["POSTGRES_DB"] = "vidgen";
process.env["API_INTERNAL_TOKEN"] = "internal-token-internal-token-32";
delete process.env["NATS_URL"];
delete process.env["NOVU_API_URL"];
delete process.env["NOVU_API_KEY"];

interface FakeUser {
  userId: string;
  email: string;
}
interface FakeMembership {
  workspaceId: string;
  userId: string;
  role: "owner" | "editor" | "viewer";
}
interface FakeAsset {
  assetId: string;
  workspaceId: string;
  sourceUri: string;
  sha256: string;
  durationMs: number | null;
  mime: string;
  createdBy: string | null;
  capturedVia: string | null;
  tierAtUpload: string | null;
  createdAt: Date;
}
interface FakeRendition {
  renditionId: string;
  workspaceId: string;
  assetId: string;
  kind: string;
  uri: string;
  paramsJson: Record<string, unknown>;
  createdAt: Date;
}
interface FakeTranscriptSegment {
  segmentId: string;
  startMs: number;
  endMs: number;
  text: string;
  confidence: number | null;
  speaker: string | null;
  words: { startMs: number; endMs: number; text: string }[];
}
interface FakeTranscript {
  transcriptId: string;
  workspaceId: string;
  assetId: string;
  language: string;
  model: string;
  version: number;
  segments: FakeTranscriptSegment[];
  createdAt: Date;
}

const store = {
  users: new Map<string, FakeUser>(),
  members: [] as FakeMembership[],
  assets: [] as FakeAsset[],
  renditions: [] as FakeRendition[],
  transcripts: [] as FakeTranscript[],
  reset(): void {
    this.users.clear();
    this.members.length = 0;
    this.assets.length = 0;
    this.renditions.length = 0;
    this.transcripts.length = 0;
  },
};

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const ID_BY_EMAIL: Record<string, string> = {
  "alice@example.com": ALICE_ID,
};

vi.mock("../db/client.js", () => ({
  getDb: () => ({}) as unknown,
  closeDb: async () => {},
  withWorkspace: async <T>(_id: string, fn: (tx: unknown) => Promise<T>) => fn({}),
  withUserContext: async <T>(_id: string, fn: (tx: unknown) => Promise<T>) => fn({}),
  __setDbForTests: () => {},
  upsertUserByEmail: async (email: string) => {
    const key = email.trim().toLowerCase();
    const existing = store.users.get(key);
    if (existing) return existing.userId;
    const userId =
      ID_BY_EMAIL[key] ??
      `00000000-0000-4000-8000-${String(store.users.size + 1).padStart(12, "0")}`;
    store.users.set(key, { userId, email: key });
    return userId;
  },
  createWorkspaceForUser: async (workspaceId: string) => workspaceId,
}));

vi.mock("../db/repo.ts", () => ({
  findUserById: async (userId: string) =>
    [...store.users.values()].find((u) => u.userId === userId) ?? null,
  listMembershipsForUser: async (userId: string) =>
    store.members
      .filter((m) => m.userId === userId)
      .map((m) => ({ workspaceId: m.workspaceId, role: m.role })),
  listWorkspacesByIds: async () => [],
  listWorkspacesForUser: async () => [],
  findWorkspaceById: async () => null,
}));

vi.mock("../db/assets-repo.ts", () => ({
  upsertAsset: async (input: {
    workspaceId: string;
    assetId?: string;
    sourceUri: string;
    sha256: string;
    mime: string;
    durationMs?: number | null;
    createdBy?: string | null;
    capturedVia?: string | null;
    tierAtUpload?: string | null;
  }) => {
    const existing = store.assets.find(
      (a) => a.workspaceId === input.workspaceId && a.sha256 === input.sha256,
    );
    if (existing) return { row: existing, deduped: true };
    const row: FakeAsset = {
      assetId: input.assetId ?? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: input.workspaceId,
      sourceUri: input.sourceUri,
      sha256: input.sha256,
      mime: input.mime,
      durationMs: input.durationMs ?? null,
      createdBy: input.createdBy ?? null,
      capturedVia: input.capturedVia ?? null,
      tierAtUpload: input.tierAtUpload ?? null,
      createdAt: new Date("2024-01-01T00:00:00Z"),
    };
    store.assets.push(row);
    return { row, deduped: false };
  },
  findAssetById: async (workspaceId: string, assetId: string) =>
    store.assets.find((a) => a.workspaceId === workspaceId && a.assetId === assetId) ?? null,
  findAssetBySha256: async (workspaceId: string, sha256: string) =>
    store.assets.find((a) => a.workspaceId === workspaceId && a.sha256 === sha256) ?? null,
  updateAssetDuration: async () => {},
}));

vi.mock("../db/renditions-repo.ts", () => ({
  upsertRendition: async (input: {
    workspaceId: string;
    assetId: string;
    kind: string;
    uri: string;
    paramsJson?: Record<string, unknown>;
  }) => {
    const filtered = store.renditions.filter(
      (r) =>
        !(
          r.workspaceId === input.workspaceId &&
          r.assetId === input.assetId &&
          r.kind === input.kind
        ),
    );
    store.renditions.length = 0;
    store.renditions.push(...filtered);
    const row: FakeRendition = {
      renditionId: `r-${store.renditions.length + 1}`,
      workspaceId: input.workspaceId,
      assetId: input.assetId,
      kind: input.kind,
      uri: input.uri,
      paramsJson: input.paramsJson ?? {},
      createdAt: new Date("2024-01-01T00:00:00Z"),
    };
    store.renditions.push(row);
    return row;
  },
  listRenditionsForAsset: async (workspaceId: string, assetId: string) =>
    store.renditions.filter((r) => r.workspaceId === workspaceId && r.assetId === assetId),
}));

vi.mock("../db/transcripts-repo.ts", () => ({
  upsertTranscript: async (input: {
    workspaceId: string;
    assetId: string;
    language: string;
    model: string;
    segments: Array<{
      startMs: number;
      endMs: number;
      text: string;
      confidence: number | null;
      speaker?: string | null;
      words: Array<{ startMs: number; endMs: number; text: string }>;
    }>;
  }) => {
    const existing = store.transcripts.find(
      (t) =>
        t.workspaceId === input.workspaceId &&
        t.assetId === input.assetId &&
        t.model === input.model,
    );
    if (existing) {
      const wordCount = existing.segments.reduce((acc, s) => acc + s.words.length, 0);
      return {
        row: {
          transcriptId: existing.transcriptId,
          workspaceId: existing.workspaceId,
          assetId: existing.assetId,
          language: existing.language,
          model: existing.model,
          version: existing.version,
          createdAt: existing.createdAt,
        },
        deduped: true,
        wordCount,
      };
    }
    const segs: FakeTranscriptSegment[] = input.segments.map((s, i) => ({
      segmentId: `seg-${i + 1}`,
      startMs: s.startMs,
      endMs: s.endMs,
      text: s.text,
      confidence: s.confidence === null ? null : Math.round(s.confidence * 100),
      speaker: s.speaker ?? null,
      words: s.words.map((w) => ({ startMs: w.startMs, endMs: w.endMs, text: w.text })),
    }));
    const row: FakeTranscript = {
      transcriptId: `tr-${store.transcripts.length + 1}`,
      workspaceId: input.workspaceId,
      assetId: input.assetId,
      language: input.language,
      model: input.model,
      version: 1,
      segments: segs,
      createdAt: new Date("2024-02-02T02:02:02Z"),
    };
    store.transcripts.push(row);
    const wordCount = segs.reduce((acc, s) => acc + s.words.length, 0);
    return {
      row: {
        transcriptId: row.transcriptId,
        workspaceId: row.workspaceId,
        assetId: row.assetId,
        language: row.language,
        model: row.model,
        version: row.version,
        createdAt: row.createdAt,
      },
      deduped: false,
      wordCount,
    };
  },
  findTranscriptById: async () => null,
}));

// Workflow starter — capture the calls.
const startedWorkflows: Array<{
  workspace_id: string;
  asset_id: string;
  upload_id: string;
  upload_key: string;
  mime: string;
  source_name: string;
  created_by?: string | null;
}> = [];

vi.mock("../temporal-client.js", () => ({
  getIngestWorkflowStarter:
    async () =>
    async (input: {
      workspace_id: string;
      asset_id: string;
      upload_id: string;
      upload_key: string;
      mime: string;
      source_name: string;
      created_by?: string | null;
    }) => {
      startedWorkflows.push(input);
      return { workflowId: `ingest-${input.asset_id}`, runId: "run-1" };
    },
  closeTemporal: async () => {},
}));

const { buildServer } = await import("../server.js");

type FastifyApp = Awaited<ReturnType<typeof buildServer>>;

let app: FastifyApp;

const VALID_WS = "ws-acme";
const INTERNAL_TOKEN = process.env["API_INTERNAL_TOKEN"]!;

function aliceVerifier() {
  return async () => ({
    payload: { iss: "test", email: "alice@example.com", azp: "app-web", sub: "kc-alice" } as never,
  });
}

beforeAll(async () => {
  app = await buildServer({ serverOptions: { logger: false } });
  app.authVerifier = aliceVerifier();
});

beforeEach(() => {
  store.reset();
  startedWorkflows.length = 0;
  app.authVerifier = aliceVerifier();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("POST /internal/tus/pre-create", () => {
  function payload(meta: Record<string, string>) {
    return {
      Type: "pre-create",
      Event: {
        Upload: { ID: "u-1", MetaData: meta },
      },
    };
  }

  it("400 when workspaceId is missing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/pre-create",
      payload: payload({ authToken: "tok", filename: "x.mp4", filetype: "video/mp4" }),
    });
    expect(res.statusCode).toBe(400);
  });

  it("401 when authToken is missing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/pre-create",
      payload: payload({ workspaceId: VALID_WS, filename: "x.mp4", filetype: "video/mp4" }),
    });
    expect(res.statusCode).toBe(401);
  });

  it("415 when mime is unsupported", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/pre-create",
      payload: payload({
        workspaceId: VALID_WS,
        authToken: "tok",
        filename: "x.bin",
        filetype: "application/octet-stream",
      }),
    });
    expect(res.statusCode).toBe(415);
  });

  it("401 when JWT fails verification", async () => {
    app.authVerifier = async () => {
      throw new Error("bad sig");
    };
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/pre-create",
      payload: payload({
        workspaceId: VALID_WS,
        authToken: "tok",
        filename: "x.mp4",
        filetype: "video/mp4",
      }),
    });
    expect(res.statusCode).toBe(401);
  });

  it("403 when caller is not a workspace member", async () => {
    // Alice exists (resolved via upsert) but isn't a member of ws-acme.
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/pre-create",
      payload: payload({
        workspaceId: VALID_WS,
        authToken: "tok",
        filename: "x.mp4",
        filetype: "video/mp4",
      }),
    });
    expect(res.statusCode).toBe(403);
  });

  it("200 and echoes safe metadata when authorised", async () => {
    store.members.push({ workspaceId: VALID_WS, userId: ALICE_ID, role: "owner" });
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/pre-create",
      payload: payload({
        workspaceId: VALID_WS,
        authToken: "tok",
        filename: "video.mp4",
        filetype: "video/mp4",
      }),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ChangeFileInfo: { MetaData: Record<string, string> };
    };
    expect(body.ChangeFileInfo.MetaData["workspaceId"]).toBe(VALID_WS);
    expect(body.ChangeFileInfo.MetaData["userId"]).toBe(ALICE_ID);
    expect(body.ChangeFileInfo.MetaData["original_filename"]).toBe("video.mp4");
    expect(body.ChangeFileInfo.MetaData["mime"]).toBe("video/mp4");
    // The JWT must NEVER leak back into the upload's persisted metadata.
    expect(body.ChangeFileInfo.MetaData).not.toHaveProperty("authToken");
  });
});

describe("POST /internal/tus/post-finish", () => {
  it("400 when Upload.ID is missing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/post-finish",
      payload: { Type: "post-finish", Event: { Upload: { MetaData: {} } } },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 when workspaceId metadata is missing (pre-create skipped)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/post-finish",
      payload: {
        Type: "post-finish",
        Event: { Upload: { ID: "u-1", MetaData: {} } },
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("200 and starts an IngestAssetWorkflow when authorised", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/tus/post-finish",
      payload: {
        Type: "post-finish",
        Event: {
          Upload: {
            ID: "u-abc",
            Size: 1024,
            MetaData: {
              workspaceId: VALID_WS,
              userId: ALICE_ID,
              original_filename: "x.mp4",
              mime: "video/mp4",
            },
            Storage: { Key: "u-abc.bin" },
          },
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(startedWorkflows).toHaveLength(1);
    const start = startedWorkflows[0]!;
    expect(start.workspace_id).toBe(VALID_WS);
    expect(start.upload_id).toBe("u-abc");
    expect(start.upload_key).toBe("u-abc.bin");
    expect(start.mime).toBe("video/mp4");
    expect(start.source_name).toBe("x.mp4");
    expect(start.created_by).toBe(ALICE_ID);
    // The route mints a fresh asset_id; the workflow id is derived
    // from it deterministically (`ingest-{asset_id}`).
    const body = res.json() as { workflow_id: string; asset_id: string };
    expect(body.workflow_id).toBe(`ingest-${body.asset_id}`);
  });
});

describe("internal HMAC-protected endpoints", () => {
  it("rejects /internal/assets without the internal token", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/assets",
      payload: {
        workspace_id: VALID_WS,
        source_uri: "s3://media-raw/x",
        sha256: "0".repeat(64),
        mime: "video/mp4",
      },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects /internal/assets with a wrong-length token", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/assets",
      headers: { "x-vidgen-internal-token": "wrong" },
      payload: {
        workspace_id: VALID_WS,
        source_uri: "s3://media-raw/x",
        sha256: "0".repeat(64),
        mime: "video/mp4",
      },
    });
    expect(res.statusCode).toBe(401);
  });

  it("creates an asset (201) and returns dedup=true on the second call", async () => {
    const headers = { "x-vidgen-internal-token": INTERNAL_TOKEN };
    const sha = "a".repeat(64);
    const body = {
      workspace_id: VALID_WS,
      asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      source_uri: "s3://media-raw/ws-acme/aaaa/source.mp4",
      sha256: sha,
      mime: "video/mp4",
    };

    const first = await app.inject({
      method: "POST",
      url: "/internal/assets",
      headers,
      payload: body,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().deduped).toBe(false);

    const second = await app.inject({
      method: "POST",
      url: "/internal/assets",
      headers,
      payload: body,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().deduped).toBe(true);
  });

  it("rejects malformed sha256 / workspace_id / asset_id", async () => {
    const headers = { "x-vidgen-internal-token": INTERNAL_TOKEN };
    const cases = [
      { workspace_id: "", source_uri: "s3://x/y", sha256: "0".repeat(64), mime: "video/mp4" },
      {
        workspace_id: VALID_WS,
        source_uri: "s3://x/y",
        sha256: "Z".repeat(64),
        mime: "video/mp4",
      },
      {
        workspace_id: VALID_WS,
        source_uri: "s3://x/y",
        sha256: "0".repeat(64),
        mime: "video/mp4",
        asset_id: "not-a-uuid",
      },
    ];
    for (const body of cases) {
      const res = await app.inject({
        method: "POST",
        url: "/internal/assets",
        headers,
        payload: body,
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it("creates a rendition (201) with valid token", async () => {
    const headers = { "x-vidgen-internal-token": INTERNAL_TOKEN };
    const res = await app.inject({
      method: "POST",
      url: "/internal/renditions",
      headers,
      payload: {
        workspace_id: VALID_WS,
        asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        kind: "mezzanine",
        uri: "s3://media-derived/ws-acme/aaaa/mezz.mp4",
        params_json: { crf: 23 },
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.kind).toBe("mezzanine");
    expect(body.uri).toContain("mezz.mp4");
  });
});

// T-033 — GET /internal/assets/by-sha256 is the read side of the
// content-addressed dedup primitive. The IngestAssetWorkflow calls
// it inside the dedup short-circuit so the published
// `asset.ingested` event carries the same metadata (notably
// `duration_ms`) consumers saw on the original ingest.
describe("GET /internal/assets/by-sha256 (T-033)", () => {
  const sha = "b".repeat(64);
  const HEADERS = { "x-vidgen-internal-token": INTERNAL_TOKEN } as const;

  async function seedAsset(durationMs: number | null = 12_345): Promise<void> {
    store.assets.push({
      assetId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      workspaceId: VALID_WS,
      sourceUri: "s3://media-raw/ws-acme/cccc/source.mp4",
      sha256: sha,
      mime: "video/mp4",
      durationMs,
      createdBy: null,
      capturedVia: "tus",
      tierAtUpload: "free",
      createdAt: new Date("2024-01-02T03:04:05Z"),
    });
  }

  it("401 without the internal token", async () => {
    await seedAsset();
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/by-sha256?workspace_id=${VALID_WS}&sha256=${sha}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it("400 when workspace_id is missing", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/by-sha256?sha256=${sha}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 when sha256 is malformed", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/by-sha256?workspace_id=${VALID_WS}&sha256=not-hex`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(400);
  });

  it("404 when no asset with that sha256 exists in the workspace", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/by-sha256?workspace_id=${VALID_WS}&sha256=${sha}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(404);
    const body = res.json() as { title: string; status: number };
    expect(body.status).toBe(404);
  });

  it("200 with the asset wire payload (including duration_ms) on a hit", async () => {
    await seedAsset(54_321);
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/by-sha256?workspace_id=${VALID_WS}&sha256=${sha}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      asset_id: string;
      workspace_id: string;
      sha256: string;
      duration_ms: number | null;
      mime: string;
      tier_at_upload: string | null;
      created_at: string;
    };
    expect(body.asset_id).toBe("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    expect(body.workspace_id).toBe(VALID_WS);
    expect(body.sha256).toBe(sha);
    expect(body.duration_ms).toBe(54_321);
    expect(body.mime).toBe("video/mp4");
    expect(body.tier_at_upload).toBe("free");
    // ISO timestamp serialisation — Date → string round-trip.
    expect(body.created_at).toBe("2024-01-02T03:04:05.000Z");
  });

  it("returns duration_ms=null cleanly when the asset row has none", async () => {
    await seedAsset(null);
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/by-sha256?workspace_id=${VALID_WS}&sha256=${sha}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { duration_ms: number | null }).duration_ms).toBeNull();
  });
});

// T-040 — GET /internal/assets/:assetId/audio-rendition is the
// read-side lookup the TranscribeAssetWorkflow's loadAudio activity
// uses to fetch the 16 kHz mono WAV URI for whisper. It returns 404
// for either a missing asset or an asset with no audio rendition,
// so the workflow surfaces a clear failure either way.
describe("GET /internal/assets/:assetId/audio-rendition (T-040)", () => {
  const ASSET_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const HEADERS = { "x-vidgen-internal-token": INTERNAL_TOKEN } as const;

  function seedAssetAndAudio(): void {
    store.assets.push({
      assetId: ASSET_ID,
      workspaceId: VALID_WS,
      sourceUri: "s3://media-raw/ws-acme/dddd/source.mp4",
      sha256: "d".repeat(64),
      mime: "video/mp4",
      durationMs: 30_000,
      createdBy: ALICE_ID,
      capturedVia: "tus",
      tierAtUpload: "free",
      createdAt: new Date("2024-03-03T03:03:03Z"),
    });
    store.renditions.push({
      renditionId: "r-audio",
      workspaceId: VALID_WS,
      assetId: ASSET_ID,
      kind: "audio",
      uri: "s3://media-derived/ws-acme/dddd/audio.wav",
      paramsJson: { sample_rate: 16000, channels: 1 },
      createdAt: new Date("2024-03-03T03:03:04Z"),
    });
  }

  it("401 without the internal token", async () => {
    seedAssetAndAudio();
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/${ASSET_ID}/audio-rendition?workspace_id=${VALID_WS}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it("400 when workspace_id is missing", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/${ASSET_ID}/audio-rendition`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 when assetId is not a UUID", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/not-a-uuid/audio-rendition?workspace_id=${VALID_WS}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(400);
  });

  it("404 when the asset does not exist in the workspace", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/${ASSET_ID}/audio-rendition?workspace_id=${VALID_WS}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(404);
  });

  it("404 when the asset has no audio rendition", async () => {
    // Asset exists but only has a mezzanine — not an audio rendition.
    store.assets.push({
      assetId: ASSET_ID,
      workspaceId: VALID_WS,
      sourceUri: "s3://media-raw/ws-acme/dddd/source.mp4",
      sha256: "d".repeat(64),
      mime: "video/mp4",
      durationMs: 30_000,
      createdBy: ALICE_ID,
      capturedVia: "tus",
      tierAtUpload: "free",
      createdAt: new Date("2024-03-03T03:03:03Z"),
    });
    store.renditions.push({
      renditionId: "r-mezz",
      workspaceId: VALID_WS,
      assetId: ASSET_ID,
      kind: "mezzanine",
      uri: "s3://media-derived/ws-acme/dddd/mezz.mp4",
      paramsJson: {},
      createdAt: new Date(),
    });
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/${ASSET_ID}/audio-rendition?workspace_id=${VALID_WS}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(404);
  });

  it("200 with the audio rendition wire payload when present", async () => {
    seedAssetAndAudio();
    const res = await app.inject({
      method: "GET",
      url: `/internal/assets/${ASSET_ID}/audio-rendition?workspace_id=${VALID_WS}`,
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      rendition_id: string;
      asset_id: string;
      workspace_id: string;
      kind: string;
      uri: string;
      params_json: Record<string, unknown>;
    };
    expect(body.rendition_id).toBe("r-audio");
    expect(body.asset_id).toBe(ASSET_ID);
    expect(body.workspace_id).toBe(VALID_WS);
    expect(body.kind).toBe("audio");
    expect(body.uri).toBe("s3://media-derived/ws-acme/dddd/audio.wav");
    expect(body.params_json).toEqual({ sample_rate: 16000, channels: 1 });
  });
});

// T-040 — POST /internal/transcripts is the write side of the
// transcript pipeline. Idempotent on (asset_id, model): a second
// call with the same model returns the existing transcript with
// `deduped: true` and HTTP 200, while a fresh call returns
// `deduped: false` and HTTP 201.
describe("POST /internal/transcripts (T-040)", () => {
  const ASSET_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const HEADERS = { "x-vidgen-internal-token": INTERNAL_TOKEN } as const;

  function validBody() {
    return {
      workspace_id: VALID_WS,
      asset_id: ASSET_ID,
      language: "en",
      model: "whisper.cpp/ggml-small",
      segments: [
        {
          start_ms: 0,
          end_ms: 1000,
          text: "Hello world.",
          confidence: 0.87,
          words: [
            { start_ms: 0, end_ms: 500, text: "Hello" },
            { start_ms: 500, end_ms: 1000, text: "world." },
          ],
        },
        {
          start_ms: 1000,
          end_ms: 2000,
          text: "Goodbye.",
          confidence: null,
          words: [{ start_ms: 1000, end_ms: 2000, text: "Goodbye." }],
        },
      ],
    };
  }

  it("401 without the internal token", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/transcripts",
      payload: validBody(),
    });
    expect(res.statusCode).toBe(401);
  });

  it("400 when workspace_id is missing", async () => {
    const body = validBody();
    delete (body as Record<string, unknown>).workspace_id;
    const res = await app.inject({
      method: "POST",
      url: "/internal/transcripts",
      headers: HEADERS,
      payload: body,
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 when asset_id is not a UUID", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/transcripts",
      headers: HEADERS,
      payload: { ...validBody(), asset_id: "not-a-uuid" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 when language or model is missing", async () => {
    for (const field of ["language", "model"] as const) {
      const body = validBody();
      delete (body as Record<string, unknown>)[field];
      const res = await app.inject({
        method: "POST",
        url: "/internal/transcripts",
        headers: HEADERS,
        payload: body,
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it("400 when a segment has end_ms < start_ms", async () => {
    const body = validBody();
    body.segments[0]!.end_ms = 0;
    body.segments[0]!.start_ms = 100;
    const res = await app.inject({
      method: "POST",
      url: "/internal/transcripts",
      headers: HEADERS,
      payload: body,
    });
    expect(res.statusCode).toBe(400);
  });

  it("201 on a fresh insert with word_count populated", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/internal/transcripts",
      headers: HEADERS,
      payload: validBody(),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      transcript_id: string;
      asset_id: string;
      workspace_id: string;
      language: string;
      model: string;
      version: number;
      word_count: number;
      deduped: boolean;
    };
    expect(body.asset_id).toBe(ASSET_ID);
    expect(body.workspace_id).toBe(VALID_WS);
    expect(body.language).toBe("en");
    expect(body.model).toBe("whisper.cpp/ggml-small");
    expect(body.version).toBe(1);
    expect(body.word_count).toBe(3); // 2 + 1 words across segments
    expect(body.deduped).toBe(false);
    expect(body.transcript_id).toBeTruthy();
  });

  it("200 with deduped=true on the second call with the same model", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/internal/transcripts",
      headers: HEADERS,
      payload: validBody(),
    });
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { transcript_id: string }).transcript_id;

    const second = await app.inject({
      method: "POST",
      url: "/internal/transcripts",
      headers: HEADERS,
      payload: validBody(),
    });
    expect(second.statusCode).toBe(200);
    const body = second.json() as { transcript_id: string; deduped: boolean; word_count: number };
    expect(body.deduped).toBe(true);
    expect(body.transcript_id).toBe(firstId);
    expect(body.word_count).toBe(3);
  });
});
