/**
 * BM25 as an opt-in strategy (target §6): a `lakebase_bm25` top-K with the
 * app's scope applied on the join AFTER the index answers, whether that cut
 * the list short, and the boot decision between BM25, the `ts_rank` fallback
 * and refusing to start.
 *
 * WHY THE SCOPE GOES OUTSIDE. The index hands back its candidates before any
 * WHERE runs (its prefilter is off by default and slow when on), so a scope
 * inside the scored statement only spends the candidate budget. Outside, the
 * count of what the index returned is exact, and a full top-K that the scope
 * cut below `limit` is reported as `incomplete`: rows past the top-K may match.
 *
 * Only for a database whose host ships the `lakebase_text` extension. The
 * statement is not executed in this repo's tests (see `bm25Query`).
 */
import { type Bm25QueryInput, bm25Query } from "./bm25-query.ts";
import { type Fragment, sql, toParts } from "./fragment.ts";

/** `bm25Query` as a fragment, so it composes with the `sql` tag. */
export function bm25Fragment(input: Bm25QueryInput): Fragment {
  const q = bm25Query(input);
  const out = { text: "", params: [] as unknown[] };
  for (const part of toParts({ text: q.text, params: q.params })) {
    if (typeof part === "string") out.text += part;
    else {
      out.params.push(part.param);
      out.text += `$${out.params.length}`;
    }
  }
  return out;
}

export interface Bm25ScopedInput {
  /** The index's top-K; `limit` here is how many candidates to ask for. */
  readonly top: Bm25QueryInput;
  /**
   * The columns of each hit, over `b` (the top-K: `b.key`, `b.score`) and
   * whatever `join` brings in. Must not be named `top_k` or `__bm25_pos`.
   */
  readonly select: Fragment;
  /** Joins onto `b`, such as `JOIN entities e ON e.id = b.key`. */
  readonly join: Fragment;
  /** The scope, ANDed after the join. Starts with neither `AND` nor `WHERE`. */
  readonly where?: Fragment;
  /** Tiebreak after `b.score` (BM25 scores are negative, lower is better). */
  readonly tiebreak?: Fragment;
  /** Hits to keep after the scope. */
  readonly limit: number;
}

/**
 * One row per hit, plus `top_k` (how many candidates the index returned) on
 * every row. When the scope kept nothing, ONE row comes back with every hit
 * column null and `top_k` set, so the count always arrives: read it with
 * {@link bm25ScopedResult}.
 */
export function bm25Scoped(input: Bm25ScopedInput): Fragment {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new Error(`rootstock bm25Scoped: limit must be a positive integer, got ${input.limit}`);
  }
  const where = input.where ? sql`\n     WHERE ${input.where}` : sql``;
  const tiebreak = input.tiebreak ? sql`, ${input.tiebreak}` : sql``;
  return sql`WITH b AS MATERIALIZED (${bm25Fragment(input.top)}),
  hits AS (
    SELECT ${input.select}, row_number() OVER (ORDER BY b.score${tiebreak}) AS __bm25_pos
      FROM b
      ${input.join}${where}
     ORDER BY b.score${tiebreak}
     LIMIT ${input.limit}
  )
SELECT h.*, (SELECT count(*) FROM b)::int AS top_k
  FROM (SELECT 1) one
  LEFT JOIN hits h ON true
 ORDER BY h.__bm25_pos`;
}

/**
 * The hits of a {@link bm25Scoped} statement and whether the scope cut the
 * list: the index returned a full top-K and fewer than `limit` survived.
 * `present` says which column is null on the placeholder row (any column the
 * select always fills, such as the key).
 */
export function bm25ScopedResult<R extends { top_k: number | string }>(
  rows: readonly R[],
  options: { readonly limit: number; readonly topK: number; readonly present: keyof R },
): { items: Omit<R, "top_k" | "__bm25_pos">[]; incomplete: boolean } {
  const items = rows
    .filter((r) => r[options.present] !== null && r[options.present] !== undefined)
    .map((r) => {
      const { top_k: _t, __bm25_pos: _p, ...rest } = r as R & { __bm25_pos?: unknown };
      return rest;
    });
  const topK = Number(rows[0]?.top_k ?? 0);
  return { items, incomplete: topK >= options.topK && items.length < options.limit };
}

/**
 * What a server found at boot. `bm25`: every required index is there.
 * `fallback`: some are missing where the extension cannot exist (tests, a
 * laptop), so the app ranks with `ts_rank`. `refuse`: some are missing on the
 * host that has the extension, where serving the old ranking silently is the
 * wrong answer, so the app does not start. `missing` names what is absent.
 */
export type Bm25AtBoot = { kind: "bm25" } | { kind: "fallback" | "refuse"; missing: string[] };

export function decideBm25(
  onBm25Host: boolean,
  required: readonly string[],
  found: readonly string[],
): Bm25AtBoot {
  const missing = required.filter((n) => !found.includes(n));
  if (missing.length === 0) return { kind: "bm25" };
  return { kind: onBm25Host ? "refuse" : "fallback", missing };
}

/**
 * The names of the valid indexes on `table` built with `accessMethod`, over
 * exactly one column, that pair an expected name with its expected column
 * (compared for equality). Select it `AS found` (a `text[]`). An index of the
 * right name built another way, or over another column, is not found.
 */
export function bm25IndexesFound(o: {
  readonly table: string;
  readonly indexes: readonly { readonly name: string; readonly column: string }[];
  readonly accessMethod?: string;
}): Fragment {
  if (o.indexes.length === 0) throw new Error("rootstock bm25IndexesFound: no indexes");
  const pairs = o.indexes
    .map((ix) => sql`(ic.relname = ${ix.name} AND a.attname = ${ix.column})`)
    .reduce((acc, next) => sql`${acc} OR ${next}`);
  return sql`ARRAY(
    SELECT ic.relname::text
      FROM pg_index i
      JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_am am ON am.oid = ic.relam
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
     WHERE i.indrelid = to_regclass(${o.table})
       AND i.indisvalid AND i.indnatts = 1
       AND am.amname = ${o.accessMethod ?? "lakebase_bm25"}
       AND (${pairs})
  )`;
}
