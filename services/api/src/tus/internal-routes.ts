/**
 * services/api/src/tus/internal-routes — `/internal/assets` +
 * `/internal/renditions` write endpoints (T-031), plus the
 * `/internal/assets/by-sha256` read endpoint (T-033).
 *
 * The worker can't reach the DB directly: it lives in its own
 * container, doesn't have the postgres adapter wired, and we want
 * data ownership to stay in the API service (one writer, one place to
 * audit). So we expose narrow internal endpoints that the worker's
 * light-pool activities (`finalize-upload`, `create-rendition`,
 * `lookup-existing-asset`) call over HTTP.
 *
 * All endpoints are guarded by `requireInternalToken` — the same
 * HMAC shared secret tusd uses. They are NOT in the public OpenAPI
 * spec (different auth, different SLA, no SDK exposure).
 *
 * Why these are the *only* worker→API touch-points:
 *   - Asset create + rendition create are the two metadata writes
 *     `IngestAssetWorkflow` performs. Everything else
 *     (publish-event, enqueue-transcription) goes via NATS / Temporal,
 *     not the DB.
 *   - The by-sha256 lookup is the only read the worker needs — it
 *     hydrates the original asset's metadata on a dedup short-circuit
 *     so the published `asset.ingested` event carries the same
 *     duration consumers saw on the original ingest (T-033).
 *
 * Architecture refs:
 *   - §5.1 — Postgres metadata only; the API owns those writes.
 *   - §6.1, §6.2 — workers do bytes, API does metadata.
 *   - §11    — `withWorkspace` in the repo enforces RLS so a bad
 *              caller can't cross workspaces even with the token.
 *   - E6     — content-addressed dedup; sha256 lookup is the read
 *              side of that primitive.
 */
import type { FastifyInstance } from "fastify";
import { findAssetById, findAssetBySha256, upsertAsset, type AssetRow } from "../db/assets-repo.js";
import {
  listRenditionsForAsset,
  upsertRendition,
  type RenditionRow,
} from "../db/renditions-repo.js";
import { upsertTranscript, type UpsertTranscriptInput } from "../db/transcripts-repo.js";
import { requireInternalToken } from "./auth.js";

const WORKSPACE_ID_RE = /^[A-Za-z0-9_\-.]+$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

interface CreateAssetBody {
  workspace_id?: string;
  asset_id?: string;
  source_uri?: string;
  sha256?: string;
  mime?: string;
  duration_ms?: number | null;
  created_by?: string | null;
  captured_via?: string | null;
  tier_at_upload?: string | null;
}

interface CreateRenditionBody {
  workspace_id?: string;
  asset_id?: string;
  kind?: string;
  uri?: string;
  params_json?: Record<string, unknown>;
}

interface CreateTranscriptBody {
  workspace_id?: string;
  asset_id?: string;
  language?: string;
  model?: string;
  segments?: Array<{
    start_ms?: number;
    end_ms?: number;
    text?: string;
    confidence?: number | null;
    speaker?: string | null;
    words?: Array<{ start_ms?: number; end_ms?: number; text?: string }>;
  }>;
}

function assetToWire(row: AssetRow): Record<string, unknown> {
  return {
    asset_id: row.assetId,
    workspace_id: row.workspaceId,
    source_uri: row.sourceUri,
    sha256: row.sha256,
    duration_ms: row.durationMs,
    mime: row.mime,
    created_by: row.createdBy,
    captured_via: row.capturedVia,
    tier_at_upload: row.tierAtUpload,
    created_at: row.createdAt.toISOString(),
  };
}

function renditionToWire(row: RenditionRow): Record<string, unknown> {
  return {
    rendition_id: row.renditionId,
    asset_id: row.assetId,
    workspace_id: row.workspaceId,
    kind: row.kind,
    uri: row.uri,
    params_json: row.paramsJson,
    created_at: row.createdAt.toISOString(),
  };
}

export function registerInternalAssetRoutes(app: FastifyInstance): void {
  // ---- GET /internal/assets/by-sha256 --------------------------------------
  //
  // Read-only lookup used by the worker's `lookupExistingAsset`
  // activity (T-033). Returns the asset wire shape on a hit, 404
  // problem+json on a miss. GET (not POST) because the call is
  // idempotent and cache-friendly; 404 (not 204) so the worker can
  // distinguish "no such asset" from "asset exists but empty body".
  app.get(
    "/internal/assets/by-sha256",
    { preHandler: [requireInternalToken] },
    async (req, reply) => {
      const query = (req.query ?? {}) as { workspace_id?: string; sha256?: string };
      const workspace_id = query.workspace_id;
      const sha256 = query.sha256;
      if (!workspace_id || !WORKSPACE_ID_RE.test(workspace_id)) {
        return reply.code(400).type("application/problem+json").send({
          type: "about:blank",
          title: "Bad Request",
          status: 400,
          detail: "workspace_id missing or malformed",
          instance: req.url,
        });
      }
      if (!sha256 || !SHA256_RE.test(sha256)) {
        return reply.code(400).type("application/problem+json").send({
          type: "about:blank",
          title: "Bad Request",
          status: 400,
          detail: "sha256 missing or not 64 lowercase hex chars",
          instance: req.url,
        });
      }
      try {
        const row = await findAssetBySha256(workspace_id, sha256);
        if (!row) {
          return reply.code(404).type("application/problem+json").send({
            type: "about:blank",
            title: "Not Found",
            status: 404,
            detail: "no asset with that sha256 in this workspace",
            instance: req.url,
          });
        }
        return reply.code(200).send(assetToWire(row));
      } catch (err) {
        req.log.error(
          { err: { message: (err as Error).message }, workspace_id, sha256 },
          "internal asset lookup failed",
        );
        return reply.code(500).type("application/problem+json").send({
          type: "about:blank",
          title: "Internal Server Error",
          status: 500,
          detail: "asset lookup failed",
          instance: req.url,
        });
      }
    },
  );

  // ---- POST /internal/assets ------------------------------------------------
  app.post("/internal/assets", { preHandler: [requireInternalToken] }, async (req, reply) => {
    const body = (req.body ?? {}) as CreateAssetBody;
    const workspace_id = body.workspace_id;
    if (!workspace_id || !WORKSPACE_ID_RE.test(workspace_id)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "workspace_id missing or malformed",
        instance: req.url,
      });
    }
    if (!body.source_uri || typeof body.source_uri !== "string") {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "source_uri missing",
        instance: req.url,
      });
    }
    if (!body.sha256 || !SHA256_RE.test(body.sha256)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "sha256 missing or not 64 lowercase hex chars",
        instance: req.url,
      });
    }
    if (!body.mime || typeof body.mime !== "string") {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "mime missing",
        instance: req.url,
      });
    }
    if (body.asset_id && !UUID_RE.test(body.asset_id)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "asset_id is not a UUID",
        instance: req.url,
      });
    }
    if (body.created_by && !UUID_RE.test(body.created_by)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "created_by is not a UUID",
        instance: req.url,
      });
    }

    try {
      const { row, deduped } = await upsertAsset({
        workspaceId: workspace_id,
        sourceUri: body.source_uri,
        sha256: body.sha256,
        mime: body.mime,
        durationMs: body.duration_ms ?? null,
        createdBy: body.created_by ?? null,
        capturedVia: body.captured_via ?? null,
        tierAtUpload: body.tier_at_upload ?? null,
        ...(body.asset_id ? { assetId: body.asset_id } : {}),
      });
      return reply.code(deduped ? 200 : 201).send({
        ...assetToWire(row),
        deduped,
      });
    } catch (err) {
      req.log.error(
        { err: { message: (err as Error).message }, workspace_id, sha256: body.sha256 },
        "internal asset upsert failed",
      );
      return reply.code(500).type("application/problem+json").send({
        type: "about:blank",
        title: "Internal Server Error",
        status: 500,
        detail: "asset upsert failed",
        instance: req.url,
      });
    }
  });

  // ---- POST /internal/renditions --------------------------------------------
  app.post("/internal/renditions", { preHandler: [requireInternalToken] }, async (req, reply) => {
    const body = (req.body ?? {}) as CreateRenditionBody;
    const workspace_id = body.workspace_id;
    if (!workspace_id || !WORKSPACE_ID_RE.test(workspace_id)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "workspace_id missing or malformed",
        instance: req.url,
      });
    }
    if (!body.asset_id || !UUID_RE.test(body.asset_id)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "asset_id missing or not a UUID",
        instance: req.url,
      });
    }
    if (!body.kind || typeof body.kind !== "string") {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "kind missing",
        instance: req.url,
      });
    }
    if (!body.uri || typeof body.uri !== "string") {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "uri missing",
        instance: req.url,
      });
    }

    try {
      const row = await upsertRendition({
        assetId: body.asset_id,
        workspaceId: workspace_id,
        kind: body.kind,
        uri: body.uri,
        paramsJson: body.params_json ?? {},
      });
      return reply.code(201).send(renditionToWire(row));
    } catch (err) {
      req.log.error(
        { err: { message: (err as Error).message }, workspace_id, asset_id: body.asset_id },
        "internal rendition upsert failed",
      );
      return reply.code(500).type("application/problem+json").send({
        type: "about:blank",
        title: "Internal Server Error",
        status: 500,
        detail: "rendition upsert failed",
        instance: req.url,
      });
    }
  });

  // ---- GET /internal/assets/:assetId/audio-rendition -----------------------
  //
  // Read-only lookup used by the worker's `loadAudio` activity (T-040).
  // The transcribe workflow needs the audio rendition URI (the
  // 16 kHz mono WAV produced by `extractAudio` in T-032) so whisper
  // can transcribe it. Returns the matching rendition wire payload
  // when an audio rendition exists for the asset, 404 otherwise.
  //
  // We DON'T expose a generic `/internal/renditions?asset_id=…` so
  // future kinds (mezzanine, thumb, hls) don't leak through this
  // narrow channel — every consumer asks for the kind it actually
  // needs.
  app.get<{ Params: { assetId: string }; Querystring: { workspace_id?: string } }>(
    "/internal/assets/:assetId/audio-rendition",
    { preHandler: [requireInternalToken] },
    async (req, reply) => {
      const { assetId } = req.params;
      const workspace_id = req.query.workspace_id;
      if (!workspace_id || !WORKSPACE_ID_RE.test(workspace_id)) {
        return reply.code(400).type("application/problem+json").send({
          type: "about:blank",
          title: "Bad Request",
          status: 400,
          detail: "workspace_id missing or malformed",
          instance: req.url,
        });
      }
      if (!assetId || !UUID_RE.test(assetId)) {
        return reply.code(400).type("application/problem+json").send({
          type: "about:blank",
          title: "Bad Request",
          status: 400,
          detail: "assetId missing or not a UUID",
          instance: req.url,
        });
      }
      try {
        // Confirm the asset exists in this workspace first so a missing
        // asset returns a clear 404 (rather than the generic "no audio
        // rendition" 404 below).
        const asset = await findAssetById(workspace_id, assetId);
        if (!asset) {
          return reply.code(404).type("application/problem+json").send({
            type: "about:blank",
            title: "Not Found",
            status: 404,
            detail: "asset not found in this workspace",
            instance: req.url,
          });
        }
        const rows = await listRenditionsForAsset(workspace_id, assetId);
        const audio = rows.find((r) => r.kind === "audio");
        if (!audio) {
          return reply.code(404).type("application/problem+json").send({
            type: "about:blank",
            title: "Not Found",
            status: 404,
            detail: "no audio rendition for this asset",
            instance: req.url,
          });
        }
        return reply.code(200).send(renditionToWire(audio));
      } catch (err) {
        req.log.error(
          { err: { message: (err as Error).message }, workspace_id, asset_id: assetId },
          "internal audio rendition lookup failed",
        );
        return reply.code(500).type("application/problem+json").send({
          type: "about:blank",
          title: "Internal Server Error",
          status: 500,
          detail: "audio rendition lookup failed",
          instance: req.url,
        });
      }
    },
  );

  // ---- POST /internal/transcripts ------------------------------------------
  //
  // Worker → API write for `TranscribeAssetWorkflow` (T-040). The
  // body is the flattened wire form of a `runWhisper` result: header
  // fields (workspace_id, asset_id, language, model) plus a nested
  // `segments[]` array each carrying its own `words[]`.
  //
  // Idempotent on `(asset_id, model)` via the unique index installed
  // by migration 0003 — a retry returns the existing transcript row
  // without re-inserting segments/words; the response body's
  // `deduped: true` lets the workflow distinguish "I created this"
  // from "this already existed".
  app.post("/internal/transcripts", { preHandler: [requireInternalToken] }, async (req, reply) => {
    const body = (req.body ?? {}) as CreateTranscriptBody;
    const workspace_id = body.workspace_id;
    if (!workspace_id || !WORKSPACE_ID_RE.test(workspace_id)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "workspace_id missing or malformed",
        instance: req.url,
      });
    }
    if (!body.asset_id || !UUID_RE.test(body.asset_id)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "asset_id missing or not a UUID",
        instance: req.url,
      });
    }
    if (!body.language || typeof body.language !== "string") {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "language missing",
        instance: req.url,
      });
    }
    if (!body.model || typeof body.model !== "string") {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "model missing",
        instance: req.url,
      });
    }
    if (!Array.isArray(body.segments)) {
      return reply.code(400).type("application/problem+json").send({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "segments must be an array",
        instance: req.url,
      });
    }

    // Normalize segment shapes — we'd rather reject malformed input
    // here than fail with a Drizzle constraint error deep in the
    // transaction. Every field is required (no defaults) because a
    // misbehaving worker is a programming bug, not a user error.
    const segments: UpsertTranscriptInput["segments"] = [];
    for (let i = 0; i < body.segments.length; i++) {
      const s = body.segments[i] as NonNullable<CreateTranscriptBody["segments"]>[number];
      if (
        !s ||
        typeof s.start_ms !== "number" ||
        typeof s.end_ms !== "number" ||
        typeof s.text !== "string" ||
        s.start_ms < 0 ||
        s.end_ms < s.start_ms
      ) {
        return reply
          .code(400)
          .type("application/problem+json")
          .send({
            type: "about:blank",
            title: "Bad Request",
            status: 400,
            detail: `segments[${i}] is malformed (start_ms/end_ms/text required, end_ms >= start_ms)`,
            instance: req.url,
          });
      }
      const words: UpsertTranscriptInput["segments"][number]["words"] = [];
      const wordsRaw = Array.isArray(s.words) ? s.words : [];
      for (let j = 0; j < wordsRaw.length; j++) {
        const w = wordsRaw[j]!;
        if (
          typeof w.start_ms !== "number" ||
          typeof w.end_ms !== "number" ||
          typeof w.text !== "string" ||
          w.start_ms < 0 ||
          w.end_ms < w.start_ms
        ) {
          return reply
            .code(400)
            .type("application/problem+json")
            .send({
              type: "about:blank",
              title: "Bad Request",
              status: 400,
              detail: `segments[${i}].words[${j}] is malformed`,
              instance: req.url,
            });
        }
        words.push({ startMs: w.start_ms, endMs: w.end_ms, text: w.text });
      }
      segments.push({
        startMs: s.start_ms,
        endMs: s.end_ms,
        text: s.text,
        confidence: typeof s.confidence === "number" ? s.confidence : null,
        speaker: typeof s.speaker === "string" ? s.speaker : null,
        words,
      });
    }

    try {
      const { row, deduped, wordCount } = await upsertTranscript({
        workspaceId: workspace_id,
        assetId: body.asset_id,
        language: body.language,
        model: body.model,
        segments,
      });
      return reply.code(deduped ? 200 : 201).send({
        transcript_id: row.transcriptId,
        asset_id: row.assetId,
        workspace_id: row.workspaceId,
        language: row.language,
        model: row.model,
        version: row.version,
        word_count: wordCount,
        deduped,
        created_at: row.createdAt.toISOString(),
      });
    } catch (err) {
      req.log.error(
        {
          err: { message: (err as Error).message },
          workspace_id,
          asset_id: body.asset_id,
          model: body.model,
        },
        "internal transcript upsert failed",
      );
      return reply.code(500).type("application/problem+json").send({
        type: "about:blank",
        title: "Internal Server Error",
        status: 500,
        detail: "transcript upsert failed",
        instance: req.url,
      });
    }
  });
}
