/**
 * A BM25 leg over a `pg_textsearch` index (Timescale's `bm25` access method,
 * PostgreSQL License), as a fragment for the app's own table.
 *
 * Where {@link bm25Query} speaks `lakebase_text` (a stored tsvector column
 * and `to_bm25query(tsvector, index)`), this speaks `pg_textsearch`: the
 * index is built over a TEXT expression with a `text_config`, and the query is
 * plain text, `<expr> <@> to_bm25query(query, 'index')`. The index tokenizes
 * the query with its own `text_config`, so there is no config to pass here.
 *
 * `document` must repeat the indexed expression exactly (an expression index
 * over `immutable_unaccent(text)` needs `immutable_unaccent(text)` here), or
 * PostgreSQL scores rows outside the index instead of walking it. `normalize`
 * applies the same wrapper to the query text, so accents fold on both sides.
 *
 * Scores are negative, lower is better. A row that shares no term with the
 * query scores 0 and is left out, so a list shorter than `limit` means that
 * few rows matched. The inner `ORDER BY` is the index scan; the outer one
 * only drops non-matches and keeps the order, with `tiebreak` after `score`.
 *
 * BEFORE FIRST USE: `pg_textsearch` must be in `shared_preload_libraries`
 * (a server restart), `create extension pg_textsearch` in the database (it is
 * not a trusted extension, so a superuser or the database owner with that
 * right runs it), and the index built. Ship the index before the code that
 * queries it. This repo's Postgres test images do not ship the extension, so
 * its tests pin the statement only; the app that adopts it owns the
 * integration test.
 *
 * `where` runs after the index hands back its candidates, so a narrow scope
 * can return fewer than `limit` rows; prefer a partial index for a fixed scope.
 */
import { type Fragment, sql, trusted } from "./fragment.ts";

const NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

function checkedName(what: string, name: string): string {
  if (!NAME.test(name)) {
    throw new Error(
      `rootstock textsearch: ${what} must be a plain lowercase name, got ${JSON.stringify(name)}`,
    );
  }
  return name;
}

export interface TextsearchRankedInput {
  /** The columns before the score (`chunk_id, article_id`). */
  readonly select: Fragment;
  /** What follows `FROM`: the indexed table, with an alias if `document` uses one. */
  readonly from: Fragment;
  /** The indexed text expression, written exactly as the index has it. */
  readonly document: Fragment;
  /** The `bm25` index's name. A plain name, checked, spliced as a literal. */
  readonly index: string;
  /** The user's query text. Bound, never spliced. */
  readonly query: string;
  /** A function applied to the query text first (the index expression's wrapper). A plain name, checked. */
  readonly normalize?: string;
  /** More predicates, after the index scan. Starts with neither `AND` nor `WHERE`. */
  readonly where?: Fragment;
  /** The score column's name. Default `score`. */
  readonly scoreAs?: string;
  /** Tiebreak after `score`, over the selected columns (`chunk_id`). Omit for none. */
  readonly tiebreak?: Fragment;
  readonly limit: number;
}

/**
 * `SELECT * FROM (SELECT <select>, (<document> <@> q)::float8 AS <scoreAs>
 * FROM <from> [WHERE <where>] ORDER BY <document> <@> q LIMIT <limit>) bm25
 * WHERE <scoreAs> < 0 ORDER BY <scoreAs>[, tiebreak]`, where `q` is
 * `to_bm25query(<query>, '<index>')`. Ask for `limit + 1` and cut with
 * `cutLeg` to learn whether the cap cut the list.
 */
export function textsearchRanked(input: TextsearchRankedInput): Fragment {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new Error(`rootstock textsearch: limit must be a positive integer, got ${input.limit}`);
  }
  const index = trusted(`'${checkedName("index", input.index)}'`);
  const as = trusted(checkedName("scoreAs", input.scoreAs ?? "score"));
  const text =
    input.normalize === undefined
      ? sql`${input.query}::text`
      : sql`${trusted(checkedName("normalize", input.normalize))}(${input.query}::text)`;
  const q = sql`to_bm25query(${text}, ${index})`;
  const where = input.where
    ? sql`
   WHERE ${input.where}`
    : sql``;
  const tiebreak = input.tiebreak ? sql`, ${input.tiebreak}` : sql``;
  return sql`SELECT * FROM (
  SELECT ${input.select}, (${input.document} <@> ${q})::float8 AS ${as}
    FROM ${input.from}${where}
   ORDER BY ${input.document} <@> ${q}
   LIMIT ${input.limit}
) bm25
 WHERE ${as} < 0
 ORDER BY ${as}${tiebreak}`;
}
