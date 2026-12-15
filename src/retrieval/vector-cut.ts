/**
 * A vector leg over an app's own tables (target §6, R1): the app writes the
 * statement (a ranked cut, usually {@link vectorRanked}, inside whatever outer
 * statement it needs), and the leg runs it with the pgvector settings the
 * app names, as SET LOCAL in a transaction the app supplies (they last until
 * that transaction ends: the leg's own, or the rest of a caller's), and
 * reports what came back as facts. Whether a short list is complete is the app's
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

import type { Sql } from "../db/transactor.ts";
import { saysIncomplete } from "./by-document.ts";
import { type Fragment, sql } from "./fragment.ts";
import type { LegStrategy } from "./run-legs.ts";

/** Runs a statement: the subset of rootstock's `Sql` (postgres.js, Bun.SQL, drizzle transactors) the leg needs. */
export type StatementRunner = Pick<Sql, "unsafe">;

/**
 * pgvector settings for one statement. Nothing is set unless named. Sent, not
 * verified. `iterative` and `maxScanTuples` need pgvector 0.8 or later: before
 * that they usually make the leg throw (`"hnsw" is a reserved prefix`, once the
 * vector library is loaded on the connection, as on any pooled connection that
 * ran a vector query), and at best are dropped. An app that may run on an older
 * pgvector checks its version before naming them. `efSearch` works on 0.7.
 */
export interface VectorSettings {
  /** `hnsw.ef_search`: rows an HNSW scan returns at most, 1 to 1,000. */
  readonly efSearch?: number;
  /** `hnsw.iterative_scan` (pgvector 0.8 and later): keep scanning past ef_search while a filter drops rows. */
  readonly iterative?: "off" | "relaxed_order" | "strict_order";
  /** `hnsw.max_scan_tuples` (pgvector 0.8 and later): the iterative scan's budget, 1 to 2,147,483,647. */
  readonly maxScanTuples?: number;
}

/**
 * What the leg knows about its run. Facts only: completeness is the caller's
 * call, and the side never says `incomplete`, so the search tool's `truncated`
 * stays false even when ef_search cut the list. When the answer must say so,
 * wrap the leg in {@link withFallback}, or map a side with `incomplete` via `side`.
 */
export interface VectorCutSide {
  /** Rows asked for: the leg's `take`. */
  readonly asked: number;
  /** Rows the statement returned. */
  readonly returned: number;
  /**
   * The defined settings the leg sent (requested, not verified: see
   * {@link VectorSettings}), or null when none were named.
   */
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
   * Runs `fn` in a real transaction, for the settings (`set_config(..., true)`
   * is SET LOCAL); `fn => fn(pool)` gives each statement its own implicit
   * transaction, so the settings do nothing. From the ctx so it can be the
   * caller's own transaction, or a savepoint in it: a SET LOCAL lasts until the
   * enclosing transaction ends, not the savepoint, so the caller's later
   * statements run under it too. Under `runLegs` `order: "concurrent"`, legs
   * sharing one handle break: given it directly, their statements interleave
   * on one connection, so one can run under another's settings while its side
   * reports its own; in a savepoint, every other query on that handle is
   * refused while it is open (`ERR_ROOTSTOCK_TX_BUSY`), failing each sibling
   * leg. Give each leg its own transaction, or run serially.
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
    !(Number.isInteger(s.maxScanTuples) && s.maxScanTuples >= 1 && s.maxScanTuples <= 2147483647)
  ) {
    throw new RangeError(
      `rootstock vectorCutLeg: maxScanTuples must be an integer from 1 to 2147483647, got ${s.maxScanTuples}`,
    );
  }
}

/** A copy of the defined known keys, or null when none is defined. */
function definedSettings(asked: VectorSettings | undefined): VectorSettings | null {
  if (!asked) return null;
  const out: Record<string, unknown> = {};
  for (const key of ["efSearch", "iterative", "maxScanTuples"] as const) {
    if (asked[key] !== undefined) out[key] = asked[key];
  }
  return Object.keys(out).length > 0 ? (out as VectorSettings) : null;
}

/** One `set_config(..., true)` per named setting, bound as text (scalars only). */
// ponytail: one round trip per named setting (at most 3) before the statement; batch them into one SELECT of set_config calls if a leg's settings latency shows up in its p50, or a fourth setting is added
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
 * one transaction from `transaction(ctx)`. Settings are checked, and an
 * aborted `signal` refused, before any statement is sent. A `Side` other than
 * {@link VectorCutSide} needs a `side` mapper.
 */
export function vectorCutLeg<Ctx, Row>(
  o: VectorCutLegOptions<Ctx, Row> & { readonly side?: undefined },
): LegStrategy<Ctx, Row, VectorCutSide>;
export function vectorCutLeg<Ctx, Row, Side>(
  o: VectorCutLegOptions<Ctx, Row, Side> & {
    readonly side: NonNullable<VectorCutLegOptions<Ctx, Row, Side>["side"]>;
  },
): LegStrategy<Ctx, Row, Side>;
export function vectorCutLeg<Ctx, Row, Side>(
  o: VectorCutLegOptions<Ctx, Row, Side>,
): LegStrategy<Ctx, Row, Side> {
  return {
    async run(ctx, take, signal) {
      const vector = o.vector(ctx);
      if (vector === null) return null;
      const settings = definedSettings(o.settings?.(ctx, take));
      if (settings) checkSettings(settings);
      const named = settings ? settingStatements(settings) : [];
      const f = o.statement(ctx, take, vector);
      signal?.throwIfAborted();
      let rows: Row[];
      if (named.length === 0) {
        rows = await o.db(ctx).unsafe<Row>(f.text, f.params);
      } else {
        if (!o.transaction) {
          throw new Error("rootstock vectorCutLeg: settings need a transaction (SET LOCAL)");
        }
        rows = await o.transaction(ctx)(async (tx) => {
          for (const s of named) await tx.unsafe(s.text, s.params);
          signal?.throwIfAborted();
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
  /** True when `when` said the first answer may be short (whether or not the fallback answered). */
  readonly doubted: boolean;
  /**
   * Whether the answer may be missing rows: the fallback's own say when it
   * answered, otherwise true when `when` doubted the first answer or its side
   * says incomplete. `saysIncomplete` and the search tool's `truncated` read it.
   */
  readonly incomplete: boolean;
  /** The fallback's side, when it ran. */
  readonly fallback?: F;
}

/**
 * Whether the first answer may be missing rows, so the fallback should run.
 * Called only when the first leg ran (an absent leg stays absent).
 */
export type FallbackWhen<Ctx, Row, S> = (
  ctx: Ctx,
  answer: { readonly rows: readonly Row[]; readonly side: S },
  take: number,
) => boolean | Promise<boolean>;

/**
 * `when` defaults to "the side says `incomplete: true`" only for a side type
 * with an `incomplete` key (`perDocument`'s, say). Any other side
 * ({@link VectorCutSide}, null) never says so, so `when` is required: with
 * `vectorCutLeg`, the app's rule, e.g. `(_c, a, take) => a.side.returned < take`.
 * With that rule, set `efSearch` to at least `take` (limit + 1 under
 * `runLegs`; HNSW returns at most ef_search rows, 40 by default) so only a
 * filter can make the list short, and expect the fallback on every honestly
 * short answer too (narrow filter, small tenant); watch `side.fellBack` for the rate.
 */
export type WithFallbackOptions<Ctx, Row, S, F> = {
  /** The leg whose rows answer when `when` says so (an exact scan, say). */
  readonly fallback: LegStrategy<Ctx, Row, F>;
} & ("incomplete" extends keyof S
  ? { readonly when?: FallbackWhen<Ctx, Row, S> }
  : { readonly when: FallbackWhen<Ctx, Row, S> });

/**
 * Runs `leg`, and `fallback` with the same take when `when` says the first
 * answer may be short: a fast index scan with an exact query behind it. The
 * fallback's rows replace the first leg's (never merged); if it does not run
 * (null), the first answer stands. The fallback must really be exact: an
 * `ORDER BY distance LIMIT n` written the obvious way is planned onto the same
 * HNSW index and returns the same capped list, so run it with the index scan
 * off (`SET LOCAL enable_indexscan = off` in its own transaction) or order by
 * an expression the index cannot serve.
 */
export function withFallback<Ctx, Row, S, F>(
  leg: LegStrategy<Ctx, Row, S>,
  o: WithFallbackOptions<Ctx, Row, S, F>,
): LegStrategy<Ctx, Row, FallbackSide<S, F>> {
  const own = (o as { readonly when?: FallbackWhen<Ctx, Row, S> }).when;
  const when: FallbackWhen<Ctx, Row, S> = own ?? ((_ctx, answer) => saysIncomplete(answer.side));
  return {
    async run(ctx, take, signal) {
      const first = await leg.run(ctx, take, signal);
      if (first === null) return null;
      const doubted = await when(ctx, first, take);
      const kept = {
        rows: first.rows,
        side: {
          inner: first.side,
          fellBack: false,
          doubted,
          incomplete: doubted || saysIncomplete(first.side),
        },
      };
      if (!doubted) return kept;
      signal?.throwIfAborted();
      const second = await o.fallback.run(ctx, take, signal);
      if (second === null) return kept;
      return {
        rows: second.rows,
        side: {
          inner: first.side,
          fellBack: true,
          doubted,
          incomplete: saysIncomplete(second.side),
          fallback: second.side,
        },
      };
    },
  };
}
