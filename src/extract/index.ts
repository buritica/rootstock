/**
 * Extraction (target layer 4b), opt-in: claims proposed from a chunk's text
 * by one model, each checked against that text and optionally verified by a
 * second (generate, then verify), and written through the write unit with
 * their evidence on every edge. Per-chunk state makes it resumable: a chunk
 * is due until it is done for the extractor's version and its current text,
 * a failure waits its backoff and is tried again, and after `maxAttempts`
 * it is dead until redriven. Model calls never run inside a transaction;
 * usage goes onto the caller's run. Every policy value (models, prompts,
 * vocabulary, what a claim becomes) is the app's.
 */

import { mapWithConcurrency } from "../concurrency/index.ts";
import type { Transactor } from "../db/index.ts";
import type { Anchor } from "../graph/chunkers.ts";
import { type GraphSpec, graphSpec, table } from "../graph/schema.ts";
import type { WriteOp, WriteUnit } from "../graph/write.ts";
import { type Evidence, findQuote, unsetStale, withEvidence } from "./evidence.ts";
import { EXTRACTION_TABLE } from "./state.ts";

export { type Evidence, findQuote, unsupportedClaimEdges } from "./evidence.ts";
export {
  EXTRACTION_TABLE,
  type ExtractionCensus,
  extractionCensus,
  extractionSchemaSql,
  redriveExtractions,
} from "./state.ts";

/** What a proposer and a verifier read: one chunk and the entity it belongs to. */
export interface ExtractionInput {
  readonly entity: {
    readonly id: string;
    readonly kind: string;
    readonly slug: string;
    readonly name: string;
  };
  readonly idx: number;
  readonly text: string;
  /** The chunk's anchor, when the spec stores anchors and its segments gave one. */
  readonly anchor: Anchor | null;
  /** The chunk's language, when the spec stores it. */
  readonly lang: string | null;
}

/** Token usage of one model call, metered onto the run. */
export interface ModelUsage {
  readonly model: string;
  readonly input: number;
  readonly output: number;
}

export interface Extractor<C> {
  /** Stamped on each state row: a bump makes every chunk due again. */
  readonly version: string;
  /** Generate: the claims a chunk's text makes. One model call, say. */
  propose(
    input: ExtractionInput,
  ): Promise<{ readonly claims: readonly C[]; readonly usage?: readonly ModelUsage[] }>;
  /** The source text a claim rests on: it must appear in the chunk (spacing and case aside) or the claim is dropped. */
  quoteOf(claim: C): string;
  /** Verify (optional): a second judgement per claim, such as a Jev yes/no question. */
  verify?(
    claim: C,
    input: ExtractionInput,
  ): Promise<{ readonly accept: boolean; readonly usage?: readonly ModelUsage[] }>;
  /**
   * What an accepted claim writes. Every `relate` op gets the evidence added
   * to its attrs; other ops (the entities it names) are written as given.
   */
  toOps(claim: C, evidence: Evidence): readonly WriteOp[];
}

/** The slice of a run extraction reports to (`runs`' `Run` fits). */
export interface ExtractionRun {
  count(name: string, n?: number): void;
  meter(model: string, input: number, output: number): void;
}

export interface ExtractOptions {
  readonly actor: string;
  /** Most chunks in one pass. */
  readonly limit: number;
  /** A chunk that fails this many times is dead until redriven. */
  readonly maxAttempts: number;
  /** The wait after the n-th failure before the chunk is due again. */
  readonly backoffMs: (attempt: number) => number;
  /** Chunks proposed at once. Default 2. */
  readonly concurrency?: number;
  /** Claims verified at once within a chunk. Default 4. */
  readonly verifyConcurrency?: number;
  readonly run?: ExtractionRun;
  /** Only chunks of these entity kinds. */
  readonly kinds?: readonly string[];
  /** Hears each chunk's failure (the state row keeps a short message). */
  readonly onError?: (chunk: { entityId: string; idx: number }, error: Error) => void;
}

export interface ExtractReport {
  readonly due: number;
  readonly done: number;
  readonly failed: number;
  /** Failures that used up `maxAttempts`. */
  readonly dead: number;
  /** Chunks whose text changed between the read and the write: left due. */
  readonly moved: number;
  readonly proposed: number;
  /** Claims whose quote is not in the chunk. */
  readonly unquoted: number;
  readonly rejected: number;
  readonly accepted: number;
}

interface DueRow {
  entity_id: string;
  idx: number;
  kind: string;
  slug: string;
  name: string;
  text: string;
  chunk_hash: string;
  attempts: number | null;
  anchor_start: number | null;
  anchor_end: number | null;
  lang: string | null;
}

/**
 * One extraction pass over due chunks: the chunks of live entities with no
 * state row for this extractor's version, a row for other text, or a failed
 * row whose wait is over; oldest first, at most `limit`. Each chunk: propose,
 * keep the claims whose quote is in the text, verify, then one transaction
 * that checks the chunk still has the text it read, writes the accepted
 * claims through `unit`, unsets this chunk's evidence from edges it no longer
 * supports, and marks the chunk done. A throw anywhere before that commit is
 * a failed attempt for that chunk alone.
 */
export async function extractDue<C>(
  db: Transactor,
  input: GraphSpec,
  unit: WriteUnit,
  extractor: Extractor<C>,
  o: ExtractOptions,
): Promise<ExtractReport> {
  const spec = graphSpec(input);
  if (!Number.isInteger(o.limit) || o.limit < 1) throw new Error("extractDue: limit");
  if (!Number.isInteger(o.maxAttempts) || o.maxAttempts < 1)
    throw new Error("extractDue: maxAttempts");
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  const X = table(spec, EXTRACTION_TABLE);
  const anchors = spec.chunks?.anchors
    ? "c.anchor_start, c.anchor_end"
    : "NULL::float8 AS anchor_start, NULL::float8 AS anchor_end";
  const lang = spec.chunks?.language ? "c.lang" : "NULL::text AS lang";
  const kinds = JSON.stringify(o.kinds ?? []);
  const due = await db.sql.unsafe<DueRow>(
    `SELECT c.entity_id, c.idx, e.kind, e.slug, e.name, c.text, c.chunk_hash,
            CASE WHEN x.input_hash = c.chunk_hash THEN x.attempts END AS attempts, ${anchors}, ${lang}
       FROM ${C} c
       JOIN ${E} e ON e.id = c.entity_id AND e.archived_at IS NULL
       LEFT JOIN ${X} x ON x.entity_id = c.entity_id AND x.idx = c.idx AND x.extractor = $1
      WHERE (jsonb_array_length($3::text::jsonb) = 0 OR e.kind IN (SELECT jsonb_array_elements_text($3::text::jsonb)))
        AND (x.entity_id IS NULL OR x.input_hash <> c.chunk_hash
             OR (x.status = 'failed' AND (x.next_at IS NULL OR x.next_at <= now())))
      ORDER BY c.entity_id, c.idx
      LIMIT $2`,
    [extractor.version, o.limit, kinds],
  );
  const totals = {
    done: 0,
    failed: 0,
    dead: 0,
    moved: 0,
    proposed: 0,
    unquoted: 0,
    rejected: 0,
    accepted: 0,
  };
  const meter = (usage: readonly ModelUsage[] | undefined) => {
    for (const u of usage ?? []) o.run?.meter(u.model, u.input, u.output);
  };

  await mapWithConcurrency([...due], o.concurrency ?? 2, async (row) => {
    // A changed text starts its attempts over.
    const prior = row.attempts ?? 0;
    const chunk: ExtractionInput = {
      entity: { id: row.entity_id, kind: row.kind, slug: row.slug, name: row.name },
      idx: row.idx,
      text: row.text,
      anchor:
        row.anchor_start == null
          ? null
          : { start: Number(row.anchor_start), end: Number(row.anchor_end) },
      lang: row.lang,
    };
    try {
      const proposal = await extractor.propose(chunk);
      meter(proposal.usage);
      const quoted: { claim: C; quote: string; at: number }[] = [];
      for (const claim of proposal.claims) {
        const quote = extractor.quoteOf(claim);
        const at = findQuote(chunk.text, quote);
        if (at < 0) totals.unquoted++;
        else quoted.push({ claim, quote, at });
      }
      const verdicts = await mapWithConcurrency(quoted, o.verifyConcurrency ?? 4, async (q) => {
        if (!extractor.verify) return true;
        const v = await extractor.verify(q.claim, chunk);
        meter(v.usage);
        return v.accept;
      });
      const accepted = quoted.filter((_, i) => verdicts[i]);
      const ops = accepted.flatMap((q) => {
        const evidence: Evidence = {
          entityId: row.entity_id,
          idx: row.idx,
          quote: q.quote,
          quoteStart: q.at,
          anchor: chunk.anchor,
          extractor: extractor.version,
          verified: extractor.verify !== undefined,
        };
        return withEvidence(extractor.toOps(q.claim, evidence), evidence);
      });
      const wrote = await db.begin(async (tx) => {
        const [still] = await tx.unsafe<{ ok: number }>(
          `SELECT 1 AS ok FROM ${C} WHERE entity_id = $1 AND idx = $2 AND chunk_hash = $3 FOR SHARE`,
          [row.entity_id, row.idx, row.chunk_hash],
        );
        if (!still) return false;
        const results = await unit.apply(tx, o.actor, ops);
        await unsetStale(tx, spec, unit, o.actor, row, results);
        await tx.unsafe(
          `INSERT INTO ${X} (entity_id, idx, extractor, input_hash, status, attempts, next_at, last_error, proposed, accepted, updated_at)
           VALUES ($1, $2, $3, $4, 'done', 0, NULL, NULL, $5, $6, now())
           ON CONFLICT (entity_id, idx, extractor) DO UPDATE
              SET input_hash = EXCLUDED.input_hash, status = 'done', attempts = 0, next_at = NULL,
                  last_error = NULL, proposed = EXCLUDED.proposed, accepted = EXCLUDED.accepted, updated_at = now()`,
          [
            row.entity_id,
            row.idx,
            extractor.version,
            row.chunk_hash,
            proposal.claims.length,
            accepted.length,
          ],
        );
        return true;
      });
      if (!wrote) {
        totals.moved++;
        return;
      }
      totals.done++;
      totals.proposed += proposal.claims.length;
      totals.rejected += quoted.length - accepted.length;
      totals.accepted += accepted.length;
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      o.onError?.({ entityId: row.entity_id, idx: row.idx }, error);
      const attempts = prior + 1;
      const dead = attempts >= o.maxAttempts;
      const message = error.message.slice(0, 500);
      await db.sql.unsafe(
        `INSERT INTO ${X} (entity_id, idx, extractor, input_hash, status, attempts, next_at, last_error, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + ($7::float8 * interval '1 millisecond'), $8, now())
         ON CONFLICT (entity_id, idx, extractor) DO UPDATE
            SET input_hash = EXCLUDED.input_hash, status = EXCLUDED.status, attempts = EXCLUDED.attempts,
                next_at = EXCLUDED.next_at, last_error = EXCLUDED.last_error, updated_at = now()`,
        [
          row.entity_id,
          row.idx,
          extractor.version,
          row.chunk_hash,
          dead ? "dead" : "failed",
          attempts,
          dead ? 0 : o.backoffMs(attempts),
          message,
        ],
      );
      if (dead) totals.dead++;
      else totals.failed++;
    }
  });
  const report = { due: due.length, ...totals };
  for (const [k, n] of Object.entries(report)) if (n > 0) o.run?.count(`extract_${k}`, n);
  return report;
}
