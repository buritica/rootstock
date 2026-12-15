/**
 * A vector leg over an app's own tables (target §6, R1): the app writes the
 * statement (a ranked cut, usually {@link vectorRanked}, inside whatever outer
 * statement it needs), and the leg runs it with the pgvector settings the
 * app names, in a transaction so the settings never outlive it, and reports
 * what came back as facts. Whether a short list is complete is the app's
 * call ({@link withFallback}): no setting tells what an index scan skipped.
 *
 * The HNSW traps this exists for: an index scan returns at most
 * `hnsw.ef_search` rows (40 unless raised), whatever the statement's LIMIT,
 * and stale (deleted, not yet vacuumed) entries count against it; a filter in
 * the statement runs on those rows, so a narrow one can empty the list unless
 * pgvector's iterative scan (0.8 and later) is on; with `relaxed_order` the
 * scan's rows are not strictly nearest first, so the outer statement must
 * order them again.
 */

import { saysIncomplete } from "./by-document.ts";
import { type Fragment, sql } from "./fragment.ts";
import type { LegStrategy } from "./run-legs.ts";

/** Runs a statement: the subset of rootstock's `Sql` (postgres.js, Bun.SQL, drizzle transactors) the leg needs. */
export interface StatementRunner {
  unsafe<T = Record<string, unknown>>(query: string, params?: readonly unknown[]): Promise<T[]>;
}

/** pgvector settings for one statement. Nothing is set unless named. */
export interface VectorSettings {
  /** `hnsw.ef_search`: rows an HNSW scan returns at most, 1 to 1,000. */
  readonly efSearch?: number;
  /** `hnsw.iterative_scan` (pgvector 0.8 and later): keep scanning past ef_search while a filter drops rows. */
  readonly iterative?: "off" | "relaxed_order" | "strict_order";
  /** `hnsw.max_scan_tuples` (pgvector 0.8 and later): the iterative scan's budget. */
  readonly maxScanTuples?: number;
}

/** What the leg knows about its run. Facts only: completeness is the caller's call. */
export interface VectorCutSide {
  /** Rows asked for: the leg's `take`. */
  readonly asked: number;
  /** Rows the statement returned. */
  readonly returned: number;
  /** The settings it ran under, or null when none were named. */
  readonly settings: VectorSettings | null;
}

export interface VectorCutLegOptions<Ctx, Row, Side = VectorCutSide> {
  /**
   * The query vector, or a ready pgvector literal (`[a,b,c]`, sent as is).
   * Null: the leg does not run (absent from the answer).
   */
  readonly vector: (ctx: Ctx) => readonly number[] | string | null;
  /**
   * The statement for `take` rows. `vector` is what `vector(ctx)` gave; pass
   * it to {@link vectorRanked} (or {@link vectorLiteral}) inside it.
   */
  readonly statement: (ctx: Ctx, take: number, vector: readonly number[] | string) => Fragment;
  /** The settings for this run, or undefined for none. Any setting needs `transaction`. */
  readonly settings?: (ctx: Ctx, take: number) => VectorSettings | undefined;
  /** Runs the statement when no setting is named. */
  readonly db: (ctx: Ctx) => StatementRunner;
  /**
   * Runs `fn` in a transaction, for the settings (`set_config(..., true)` is
   * SET LOCAL). From the ctx so it can be the caller's own transaction, or a
   * savepoint in it: a SET LOCAL made inside a savepoint lasts until the
   * enclosing transaction ends, not the savepoint, so later statements in a
   * caller's transaction run under it too.
   */
  readonly transaction?: (ctx: Ctx) => <T>(fn: (tx: StatementRunner) => Promise<T>) => Promise<T>;
  /** The side from the rows and the run's facts. Default: the facts. */
  readonly side?: (rows: readonly Row[], facts: VectorCutSide, ctx: Ctx) => Side;
}

const GUCS = {
  efSearch: "hnsw.ef_search",
  iterative: "hnsw.iterative_scan",
  maxScanTuples: "hnsw.max_scan_tuples",
} as const;

function checkSettings(s: VectorSettings): void {
  if (
    s.efSearch !== undefined &&
    !(Number.isInteger(s.efSearch) && s.efSearch >= 1 && s.efSearch <= 1000)
  ) {
    throw new RangeError(
      `rootstock vectorCutLeg: efSearch must be an integer from 1 to 1000, got ${s.efSearch}`,
    );
  }
  if (
    s.iterative !== undefined &&
    !["off", "relaxed_order", "strict_order"].includes(s.iterative)
  ) {
    throw new RangeError(`rootstock vectorCutLeg: iterative ${JSON.stringify(s.iterative)}`);
  }
  if (
    s.maxScanTuples !== undefined &&
    !(Number.isInteger(s.maxScanTuples) && s.maxScanTuples >= 1)
  ) {
    throw new RangeError(
      `rootstock vectorCutLeg: maxScanTuples must be a positive integer, got ${s.maxScanTuples}`,
    );
  }
}

/** One `set_config(..., true)` per named setting, bound as text (scalars only). */
function settingStatements(s: VectorSettings): Fragment[] {
  const out: Fragment[] = [];
  for (const key of ["efSearch", "iterative", "maxScanTuples"] as const) {
    const value = s[key];
    if (value === undefined) continue;
    out.push(sql`SELECT set_config(${GUCS[key]}::text, ${String(value)}::text, true)`);
  }
  return out;
}

/**
 * A vector leg over the caller's statement: see the module comment. The
 * statement is asked for `take` rows; with settings, it runs after them in
 * one transaction from `transaction(ctx)`. Settings are checked before any
 * statement is sent.
 */
export function vectorCutLeg<Ctx, Row, Side = VectorCutSide>(
  o: VectorCutLegOptions<Ctx, Row, Side>,
): LegStrategy<Ctx, Row, Side> {
  return {
    async run(ctx, take) {
      const vector = o.vector(ctx);
      if (vector === null) return null;
      const settings = o.settings?.(ctx, take) ?? null;
      if (settings) checkSettings(settings);
      const named = settings ? settingStatements(settings) : [];
      const f = o.statement(ctx, take, vector);
      let rows: Row[];
      if (named.length === 0) {
        rows = await o.db(ctx).unsafe<Row>(f.text, f.params);
      } else {
        if (!o.transaction) {
          throw new Error("rootstock vectorCutLeg: settings need a transaction (SET LOCAL)");
        }
        rows = await o.transaction(ctx)(async (tx) => {
          for (const s of named) await tx.unsafe(s.text, s.params);
          return tx.unsafe<Row>(f.text, f.params);
        });
      }
      const facts: VectorCutSide = { asked: take, returned: rows.length, settings };
      const side = o.side ? o.side(rows, facts, ctx) : (facts as Side);
      return { rows, side };
    },
  };
}

/** What {@link withFallback} reports beside the rows. */
export interface FallbackSide<S, F> {
  /** The first leg's side. */
  readonly inner: S;
  /** True when the fallback ran and its rows are the answer. */
  readonly fellBack: boolean;
  /** The fallback's side, when it ran. */
  readonly fallback?: F;
}

export interface WithFallbackOptions<Ctx, Row, S, F> {
  /** The leg whose rows answer when `when` says so (an exact scan, say). */
  readonly fallback: LegStrategy<Ctx, Row, F>;
  /**
   * Whether the first answer may be missing rows, so the fallback should run.
   * Default: its side says `incomplete: true`. Called only when the first leg
   * ran (an absent leg stays absent).
   */
  readonly when?: (
    ctx: Ctx,
    answer: { readonly rows: readonly Row[]; readonly side: S },
    take: number,
  ) => boolean | Promise<boolean>;
}

/**
 * Runs `leg`, and `fallback` with the same take when `when` says the first
 * answer may be short: a fast index scan with an exact query behind it. The
 * fallback's rows replace the first leg's (never merged); if it does not run
 * (null), the first answer stands.
 */
export function withFallback<Ctx, Row, S, F>(
  leg: LegStrategy<Ctx, Row, S>,
  o: WithFallbackOptions<Ctx, Row, S, F>,
): LegStrategy<Ctx, Row, FallbackSide<S, F>> {
  const when = o.when ?? ((_ctx, answer) => saysIncomplete(answer.side));
  return {
    async run(ctx, take, signal) {
      const first = await leg.run(ctx, take, signal);
      if (first === null) return null;
      if (!(await when(ctx, first, take))) {
        return { rows: first.rows, side: { inner: first.side, fellBack: false } };
      }
      signal?.throwIfAborted();
      const second = await o.fallback.run(ctx, take, signal);
      if (second === null)
        return { rows: first.rows, side: { inner: first.side, fellBack: false } };
      return {
        rows: second.rows,
        side: { inner: first.side, fellBack: true, fallback: second.side },
      };
    },
  };
}
