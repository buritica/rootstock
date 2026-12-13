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
import { WriteContentionError, type WriteOp, type WriteUnit } from "../graph/write.ts";
import {
  type Evidence,
  findQuote,
  type SupportedOps,
  takeBackLost,
  writeClaims,
} from "./evidence.ts";
import {
  checkExtractorId,
  type DueRow,
  dueChunks,
  type ExtractorId,
  markDone,
  markFailed,
} from "./state.ts";

export { type Evidence, findQuote, unsupportedClaimEdges } from "./evidence.ts";
export {
  EXTRACTION_TABLE,
  type ExtractionCensus,
  type ExtractorId,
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

export interface Extractor<C> extends ExtractorId {
  /** Generate: the claims a chunk's text makes. One model call, say. It sets its own timeout. */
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
  /** Only chunks of these entity kinds (an empty list: none). Absent: every kind. */
  readonly kinds?: readonly string[];
  /** Hears each chunk's failure, after it is stored (the state row keeps a short message). */
  readonly onError?: (chunk: { entityId: string; idx: number }, error: Error) => void;
}

export interface ExtractReport {
  readonly due: number;
  readonly done: number;
  readonly failed: number;
  /** Failures that used up `maxAttempts`. */
  readonly dead: number;
  /** Chunks whose text changed (or that went away, or another pass finished) meanwhile: nothing written. */
  readonly moved: number;
  /** Edges whose evidence came from a chunk that is gone, and was taken back. */
  readonly lost: number;
  // Claims of the chunks that are done:
  readonly proposed: number;
  /** Claims whose quote is not in the chunk. */
  readonly unquoted: number;
  readonly rejected: number;
  readonly accepted: number;
}

/** Tries at one chunk's write when other writers hold its locks: the model calls are already paid for. */
const WRITE_TRIES = 3;

/** Runs `write` again after lost lock waits; each wait is already bounded by the write unit. */
async function throughContention(write: () => Promise<void>): Promise<void> {
  for (let left = WRITE_TRIES - 1; ; left--) {
    try {
      return await write();
    } catch (err) {
      if (!(err instanceof WriteContentionError) || left === 0) throw err;
    }
  }
}

/** Rolls a chunk's write back when its text is no longer what was read. */
class ChunkMoved extends Error {}

const inputOf = (row: DueRow): ExtractionInput => ({
  entity: { id: row.entity_id, kind: row.kind, slug: row.slug, name: row.name },
  idx: row.idx,
  text: row.text,
  anchor:
    row.anchor_start == null
      ? null
      : { start: Number(row.anchor_start), end: Number(row.anchor_end) },
  lang: row.lang,
});

/** The model half of one chunk: propose, keep what the text says, verify. No database. */
async function claimsOf<C>(extractor: Extractor<C>, chunk: ExtractionInput, o: ExtractOptions) {
  const meter = (usage: readonly ModelUsage[] | undefined) => {
    for (const u of usage ?? []) o.run?.meter(u.model, u.input, u.output);
  };
  const proposal = await extractor.propose(chunk);
  meter(proposal.usage);
  const quoted = proposal.claims
    .map((claim) => {
      const quote = extractor.quoteOf(claim);
      return { claim, quote, at: findQuote(chunk.text, quote) };
    })
    .filter((q) => q.at >= 0);
  // The first failure stops the rest: no more calls are paid for a chunk that failed.
  const failures: Error[] = [];
  const verdicts = await mapWithConcurrency(quoted, o.verifyConcurrency ?? 4, async (q) => {
    if (!extractor.verify) return true;
    if (failures.length > 0) return false;
    try {
      const v = await extractor.verify(q.claim, chunk);
      meter(v.usage);
      return v.accept;
    } catch (thrown) {
      failures.push(thrown instanceof Error ? thrown : new Error(String(thrown)));
      return false;
    }
  });
  if (failures[0]) throw failures[0];
  const accepted = quoted
    .filter((_, i) => verdicts[i])
    .map((q): SupportedOps => {
      const evidence: Evidence = {
        entityId: chunk.entity.id,
        idx: chunk.idx,
        quote: q.quote,
        quoteStart: q.at,
        anchor: chunk.anchor,
        extractor: extractor.name,
        version: extractor.version,
        verified: extractor.verify !== undefined,
      };
      return { ops: extractor.toOps(q.claim, evidence), evidence };
    });
  return {
    accepted,
    counts: {
      proposed: proposal.claims.length,
      unquoted: proposal.claims.length - quoted.length,
      rejected: quoted.length - accepted.length,
      accepted: accepted.length,
    },
  };
}

function checkOptions(o: ExtractOptions): void {
  const { limit, maxAttempts, concurrency = 2, verifyConcurrency = 4 } = o;
  for (const [name, n] of Object.entries({ limit, maxAttempts, concurrency, verifyConcurrency }))
    if (!Number.isInteger(n) || n < 1) throw new Error(`extractDue: ${name}`);
}

/**
 * One extraction pass over due chunks: the chunks of live entities this
 * extractor has not read at its version and their current text, and the
 * failed ones whose wait is over; by entity and position, at most `limit`.
 * Each chunk: propose, keep the claims whose quote is in the text, verify,
 * then one transaction that writes the accepted claims through `unit`, unsets
 * this chunk's evidence from edges it no longer supports, checks the chunk
 * still has the text it read, and marks it done. A throw anywhere before that
 * commit is a failed attempt for that chunk alone. First, evidence from
 * chunks that are gone is taken back. Run it under the app's run lock: two
 * passes at once would pay for the same chunks twice.
 */
export async function extractDue<C>(
  db: Transactor,
  input: GraphSpec,
  unit: WriteUnit,
  extractor: Extractor<C>,
  o: ExtractOptions,
): Promise<ExtractReport> {
  const spec = graphSpec(input);
  checkExtractorId(extractor);
  checkOptions(o);
  const lost = await takeBackLost(db, spec, unit, o.actor, extractor.name, o.limit);
  const due = await dueChunks(db.sql, spec, extractor, o);
  const ended = { done: 0, failed: 0, dead: 0, moved: 0 };
  const claims = { proposed: 0, unquoted: 0, rejected: 0, accepted: 0 };

  const write = (row: DueRow, found: Awaited<ReturnType<typeof claimsOf<C>>>) =>
    db.begin(async (tx) => {
      const from = { name: extractor.name, entityId: row.entity_id, idx: row.idx };
      await writeClaims(tx, spec, unit, o.actor, from, found.accepted);
      // After the write unit's locks, the order ingest takes them in: entity, then chunks.
      const still = await tx.unsafe(
        `SELECT 1 AS ok FROM ${table(spec, "chunks")} WHERE entity_id = $1 AND idx = $2 AND chunk_hash = $3 FOR SHARE`,
        [row.entity_id, row.idx, row.chunk_hash],
      );
      if (still.length === 0) throw new ChunkMoved();
      await markDone(tx, spec, extractor, row, found.counts);
    });

  const fail = async (row: DueRow, error: Error) => {
    // Attempts are this version's on this text: a change of either starts over.
    const attempts = (row.attempts ?? 0) + 1;
    const dead = attempts >= o.maxAttempts;
    const waitMs = dead ? null : o.backoffMs(attempts);
    const stored = await markFailed(db.sql, spec, extractor, row, { attempts, waitMs, error });
    ended[stored ? (dead ? "dead" : "failed") : "moved"]++;
    o.onError?.({ entityId: row.entity_id, idx: row.idx }, error);
  };

  await mapWithConcurrency([...due], o.concurrency ?? 2, async (row) => {
    try {
      const found = await claimsOf(extractor, inputOf(row), o);
      await throughContention(() => write(row, found));
      ended.done++;
      for (const k of ["proposed", "unquoted", "rejected", "accepted"] as const)
        claims[k] += found.counts[k];
    } catch (thrown) {
      if (thrown instanceof ChunkMoved) ended.moved++;
      else await fail(row, thrown instanceof Error ? thrown : new Error(String(thrown)));
    }
  });
  const report = { due: due.length, lost, ...ended, ...claims };
  for (const [k, n] of Object.entries(report)) if (n > 0) o.run?.count(`extract_${k}`, n);
  return report;
}
