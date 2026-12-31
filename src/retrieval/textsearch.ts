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
 * few rows matched (with `where`, see below). The inner `ORDER BY` is the index scan;
 * the outer one only drops non-matches and keeps the order, with `tiebreak`
 * after `score`. `tiebreak` does not reach the inner `LIMIT`, so which of
 * several rows tied at the cut survive it is up to the index scan. It sits in
 * the outer statement, which sees only the subquery `bm25`: name columns as
 * `select` outputs them (`chunk_id`), never through the `from` alias
 * (`c.chunk_id` fails with "missing FROM-clause entry").
 *
 * The outer statement names the score bare over `SELECT *`: a `select` that
 * already returns a column named like `scoreAs` (`c.*` on a table with a
 * `score` column) fails as ambiguous; pick another `scoreAs`.
 *
 * An empty or all-stopword `query` is not guarded here; what
 * `to_bm25query` does with it is the extension's business, so guard an empty
 * query in the app, as with {@link bm25Query}.
 *
 * `normalize` names a function the app owns: `immutable_unaccent` in the
 * examples is an app-defined IMMUTABLE wrapper over `unaccent` (which is not
 * immutable, so it cannot sit in an index expression), the same one the index
 * uses.
 *
 * BEFORE FIRST USE: `pg_textsearch` must be in `shared_preload_libraries`
 * (a server restart), `create extension pg_textsearch` in the database (it is
 * not a trusted extension, so a superuser or the database owner with that
 * right runs it), and the index built. Ship the index before the code that
 * queries it. This repo's Postgres test images do not ship the extension, so
 * its tests pin the statement only; the app that adopts it owns the
 * integration test. Missing pieces fail at query time, never at build time:
 * "function to_bm25query does not exist" or "operator does not exist: text
 * <@> ..." means the extension is not created (or not preloaded); an unknown
 * index name errors from the extension. `bm25IndexesFound` cannot check
 * for this index at boot: it matches an indexed column, and a `pg_textsearch`
 * index is over an expression. Probe `pg_class` joined to `pg_am`
 * (`amname = 'bm25'`) by index name instead.
 *
 * `where` is a post-filter on the ordered index scan, and `pg_textsearch`
 * says it grows its internal scoring batch until the `LIMIT` is filled or the
 * matches run out (its README, "Pre-filtering and Post-filtering", v1.6.1).
 * By that account a scoped list is short only when fewer rows in the scope
 * match, and `cutLeg`'s `truncated` holds with `where` as without it. This
 * repo's tests pin the statement only, not that behaviour: an app that has
 * not checked it on its own index can wrap the leg in `withFallback` with a
 * `when` that doubts a short answer. A narrow scope makes the scan score
 * deeper before it fills the list; a partial index keeps a fixed scope cheap.
 * (`bm25Query`'s `lakebase_text` index is different: it caps its candidates
 * first, which is why `bm25Scoped` reports `incomplete`.)
 */
import { type Fragment, sql, trusted } from "./fragment.ts";
// ponytail: borrows lexical's name check; move it into fragment.ts when a third builder needs it
import { checkedName as lexicalName } from "./lexical.ts";

const checkedName = (what: string, name: string) => lexicalName(what, name, "textsearch");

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
  /** More predicates, applied as the index scan goes (it keeps scoring until `limit` is filled). Starts with neither `AND` nor `WHERE`. */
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
 * `cutLeg` to learn whether the cap cut the list; with `where` too, by
 * `pg_textsearch`'s own account (see above; not tested here).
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
