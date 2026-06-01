/**
 * services/api/db/transcripts-repo — transcripts + segments + words
 * CRUD (T-040).
 *
 * `TranscribeAssetWorkflow` produces a `runWhisper` result and POSTs
 * it to `/internal/transcripts`; that handler calls `upsertTranscript`
 * here to write the three related tables atomically:
 *
 *   - `transcripts(asset_id, model, language, version)` — header row.
 *     UNIQUE `(asset_id, model)` (migration 0003) makes this the
 *     idempotency key: a re-run with the same model collapses onto
 *     the existing row without re-inserting segments or words.
 *   - `transcript_segments` — one row per whisper segment, with the
 *     start/end offsets in ms, optional speaker tag, and a
 *     0-100-percent confidence (integer; we multiply the [0,1] float
 *     whisper emits by 100 and round).
 *   - `transcript_words`    — one row per word with start/end offsets
 *     in ms. The wire payload nests words under segments; we flatten
 *     them inside the same transaction so the foreign-key cascade
 *     stays consistent.
 *
 * Architecture refs:
 *   - §3.2 F2.4 — transcript pipeline owns these three tables.
 *   - §5.1     — Postgres metadata only; bytes (the WAV) live in MinIO.
 *   - §11      — every write goes through `withWorkspace` so the
 *                workspace_isolation RLS policy from migration 0001
 *                gates the actual visibility.
 *   - E8       — every word carries `media_id + offset_ms`; we surface
 *                that by storing `start_ms`/`end_ms` on each segment
 *                AND on each word, and join words back to the parent
 *                transcript via segment_id → transcript_id → asset_id.
 */
import { and, eq } from "drizzle-orm";
import { withWorkspace } from "./client.js";
import { transcriptSegments, transcriptWords, transcripts } from "./schema.js";

export interface TranscriptRow {
  transcriptId: string;
  assetId: string;
  workspaceId: string;
  language: string;
  model: string;
  version: number;
  createdAt: Date;
}

export interface UpsertTranscriptSegmentInput {
  startMs: number;
  endMs: number;
  text: string;
  /** Mean per-token probability (0..1) or null when whisper omitted it. */
  confidence?: number | null;
  /** Speaker label (diarization). `null` for now; populated by T-042. */
  speaker?: string | null;
  words: UpsertTranscriptWordInput[];
}

export interface UpsertTranscriptWordInput {
  startMs: number;
  endMs: number;
  text: string;
}

export interface UpsertTranscriptInput {
  workspaceId: string;
  assetId: string;
  language: string;
  /** Canonical `<engine>/<model>` string, e.g. `whisper.cpp/ggml-small`. */
  model: string;
  segments: UpsertTranscriptSegmentInput[];
}

export interface UpsertTranscriptResult {
  row: TranscriptRow;
  /** True when an existing `(asset_id, model)` row was returned without re-inserting segments. */
  deduped: boolean;
  /** Total words persisted (or pre-existing on dedup) for the transcript. */
  wordCount: number;
}

/**
 * Insert a transcript header + its segments + words, OR return the
 * existing (asset_id, model) row when a previous call already
 * persisted one. Idempotent — the ticket's "Idempotent on
 * (asset_id, model_version)" acceptance hinges on this.
 *
 * Returned `wordCount` reflects what's currently persisted (so a
 * dedup hit still returns the original word count, which feeds the
 * `asset.transcribed` event's `word_count` field).
 */
export async function upsertTranscript(
  input: UpsertTranscriptInput,
): Promise<UpsertTranscriptResult> {
  if (!input.workspaceId) throw new Error("upsertTranscript: workspaceId required");
  if (!input.assetId) throw new Error("upsertTranscript: assetId required");
  if (!input.model) throw new Error("upsertTranscript: model required");
  if (!input.language) throw new Error("upsertTranscript: language required");

  return withWorkspace(input.workspaceId, async (tx) => {
    // 1. Try to insert the header. ON CONFLICT DO NOTHING keys off the
    //    unique `(asset_id, model)` index installed by migration 0003.
    const inserted = await tx
      .insert(transcripts)
      .values({
        workspaceId: input.workspaceId,
        assetId: input.assetId,
        language: input.language,
        model: input.model,
      })
      .onConflictDoNothing({ target: [transcripts.assetId, transcripts.model] })
      .returning();

    if (!inserted[0]) {
      // Dedup path: the header already exists. Look it up and report
      // the pre-existing word count so the workflow can publish a
      // faithful `asset.transcribed` event.
      const existing = await tx
        .select()
        .from(transcripts)
        .where(
          and(
            eq(transcripts.assetId, input.assetId),
            eq(transcripts.workspaceId, input.workspaceId),
            eq(transcripts.model, input.model),
          ),
        )
        .limit(1);
      const row = existing[0];
      if (!row) {
        // The unique index should make this unreachable, but throwing
        // beats silently returning a phantom row.
        throw new Error(
          `upsertTranscript: insert returned no row but no existing row found for ` +
            `ws=${input.workspaceId} asset=${input.assetId} model=${input.model}`,
        );
      }
      const segments = await tx
        .select({ segmentId: transcriptSegments.segmentId })
        .from(transcriptSegments)
        .where(
          and(
            eq(transcriptSegments.transcriptId, row.transcriptId),
            eq(transcriptSegments.workspaceId, input.workspaceId),
          ),
        );
      let wordCount = 0;
      for (const seg of segments) {
        const words = await tx
          .select({ wordId: transcriptWords.wordId })
          .from(transcriptWords)
          .where(
            and(
              eq(transcriptWords.segmentId, seg.segmentId),
              eq(transcriptWords.workspaceId, input.workspaceId),
            ),
          );
        wordCount += words.length;
      }
      return { row: mapRow(row), deduped: true, wordCount };
    }

    // 2. Fresh insert path. Persist segments and words.
    const header = inserted[0];
    let wordCount = 0;
    for (const seg of input.segments) {
      const [segmentRow] = await tx
        .insert(transcriptSegments)
        .values({
          transcriptId: header.transcriptId,
          workspaceId: input.workspaceId,
          startMs: seg.startMs,
          endMs: seg.endMs,
          speaker: seg.speaker ?? null,
          text: seg.text,
          // `transcript_segments.confidence` is INTEGER (T-011 schema);
          // whisper emits a [0,1] float, so we store percent. Null
          // round-trips as null so callers can distinguish "no
          // estimate" from "0% confident".
          confidence: floatToPercent(seg.confidence),
        })
        .returning({ segmentId: transcriptSegments.segmentId });
      if (!segmentRow) {
        throw new Error("upsertTranscript: segment insert returned no row");
      }
      if (seg.words.length > 0) {
        await tx.insert(transcriptWords).values(
          seg.words.map((w) => ({
            segmentId: segmentRow.segmentId,
            workspaceId: input.workspaceId,
            startMs: w.startMs,
            endMs: w.endMs,
            text: w.text,
          })),
        );
        wordCount += seg.words.length;
      }
    }
    return { row: mapRow(header), deduped: false, wordCount };
  });
}

/**
 * Read-only fetch for a single transcript by id (used by future
 * routes — T-043). Returns null on miss; throws nothing else.
 */
export async function findTranscriptById(
  workspaceId: string,
  transcriptId: string,
): Promise<TranscriptRow | null> {
  return withWorkspace(workspaceId, async (tx) => {
    const rows = await tx
      .select()
      .from(transcripts)
      .where(
        and(eq(transcripts.transcriptId, transcriptId), eq(transcripts.workspaceId, workspaceId)),
      )
      .limit(1);
    return rows[0] ? mapRow(rows[0]) : null;
  });
}

function mapRow(r: typeof transcripts.$inferSelect): TranscriptRow {
  return {
    transcriptId: r.transcriptId,
    assetId: r.assetId,
    workspaceId: r.workspaceId,
    language: r.language,
    model: r.model,
    version: r.version,
    createdAt: r.createdAt,
  };
}

function floatToPercent(c: number | null | undefined): number | null {
  if (c === null || c === undefined) return null;
  if (!Number.isFinite(c)) return null;
  // Clamp to [0,1] before scaling so a future whisper variant that
  // emits values slightly outside the range can't violate downstream
  // assumptions about a 0..100 integer.
  const clamped = Math.max(0, Math.min(1, c));
  return Math.round(clamped * 100);
}
