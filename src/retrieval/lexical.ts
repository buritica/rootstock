/**
 * The lexical leg's builders (target §6): a tsquery in the form the search
 * asked for, a ranked full-text statement, and the "all words, then any
 * word" runner that reports which form answered.
 *
 * FORMS. `all` is `plainto_tsquery`: every word must match. `any` is the same
 * lexemes OR'd: one shared word is enough, a weaker signal, so a caller that
 * ran it says so. The default search runs `all` and falls back to `any` only
 * when `all` matched nothing ({@link allThenAny}).
 *
 * THE `any` SPELLINGS. Three ways to OR the lexemes are in use, and they are
 * not equal, so each is a named choice, never a default that drifts:
 *
 * - `cast` (the default): `replace(plainto_tsquery(c, q)::text, '&', '|')::tsquery`.
 *   One statement; the lexemes are kept as `plainto_tsquery` normalized them.
 * - `reparse`: the same text handed to `to_tsquery(c, ...)`, which normalizes
 *   each lexeme a second time. A stem can stem again or become a stopword, so
 *   this can match differently from `cast`. Kept for an app whose goldens
 *   were recorded with it.
 * - `lexemes` ({@link tsqueryAnyOfLexemes}): each lexeme through its own
 *   `plainto_tsquery`, joined with tsquery `||`. Needs the lexemes first
 *   ({@link lexemesOf}, one round trip), and keeps a compound word
 *   (`three-output`) as the AND its own parse gives it.
 *
 * Words are never spliced: the query text is always a bound parameter, and
 * `plainto_tsquery` never reads it as tsquery syntax. `websearch_to_tsquery`
 * is not offered: it reads `-` and `or` as operators, which turns a
 * hyphenated word into a NOT.
 */
import { type Fragment, join, sql, type Trusted, trusted } from "./fragment.ts";

export type LexicalForm = "all" | "any";

/** How `any` ORs the lexemes; see the file header. */
export type AnySpelling = "cast" | "reparse";

/** `all-then-any` (default), or one form pinned. */
export type LexicalPreference = "all-then-any" | LexicalForm;

export interface TsqueryOptions {
  /** A text-search configuration name, such as `english`. Spliced as a literal after a name check. */
  readonly config: string;
  /**
   * A function applied to the query text before parsing (an accent-folding
   * wrapper, say). Must be the same one the indexed tsvector used, or the
   * index goes unused and accents stop matching. A plain name, checked.
   */
  readonly normalize?: string;
  /** `any`'s spelling. Default `cast`. */
  readonly anySpelling?: AnySpelling;
}

const NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

/** `name` if it is a plain lowercase (optionally schema-qualified) name; throws otherwise. */
export function checkedName(what: string, name: string, module = "lexical"): string {
  if (!NAME.test(name)) {
    throw new Error(
      `rootstock ${module}: ${what} must be a plain lowercase name, got ${JSON.stringify(name)}`,
    );
  }
  return name;
}

/** `'<config>'::regconfig`, after the name check. */
export function regconfig(config: string): Trusted {
  return trusted(`'${checkedName("config", config)}'::regconfig`);
}

function queryText(query: string, o: TsqueryOptions): Fragment {
  return o.normalize === undefined
    ? sql`${query}`
    : sql`${trusted(checkedName("normalize", o.normalize))}(${query})`;
}

/** `plainto_tsquery(config, query)`: every word must match. */
export function tsqueryAll(query: string, o: TsqueryOptions): Fragment {
  return sql`plainto_tsquery(${regconfig(o.config)}, ${queryText(query, o)})`;
}

/** The query in the asked form. `any` uses `o.anySpelling`. */
export function tsquery(query: string, form: LexicalForm, o: TsqueryOptions): Fragment {
  const all = tsqueryAll(query, o);
  if (form === "all") return all;
  const ored = sql`replace(${all}::text, '&', '|')`;
  return (o.anySpelling ?? "cast") === "cast"
    ? sql`${ored}::tsquery`
    : sql`to_tsquery(${regconfig(o.config)}, ${ored})`;
}

/**
 * The distinct lexemes `tsqueryAll` would AND, as a `text[]` expression
 * (`tsvector_to_array(to_tsvector(config, query))`). Select it to get the
 * lexemes for {@link tsqueryAnyOfLexemes}, or to count them before a fallback.
 */
export function lexemesOf(query: string, o: TsqueryOptions): Fragment {
  return sql`tsvector_to_array(to_tsvector(${regconfig(o.config)}, ${queryText(query, o)}))`;
}

/**
 * The `lexemes` spelling of `any`: each lexeme through its own
 * `plainto_tsquery`, joined with tsquery `||`. `NULL::tsquery` when there are
 * none, which matches nothing (`@@ NULL` is not true). The normalize function
 * is not applied: the lexemes are already parsed.
 */
export function tsqueryAnyOfLexemes(lexemes: readonly string[], config: string): Fragment {
  if (lexemes.length === 0) return sql`NULL::tsquery`;
  const cfg = regconfig(config);
  return lexemes
    .map((l) => sql`plainto_tsquery(${cfg}, ${l})`)
    .reduce((acc, next) => sql`(${acc} || ${next})`);
}

/** One configuration's half of a lexical leg. */
export interface LexicalDocument {
  /** The tsvector the `@@` match runs on (an indexed stored column, usually). */
  readonly match: Fragment;
  /** The tsvector the rank reads. Default `match` (a live weighted vector is the usual other choice). */
  readonly rank?: Fragment;
  /** This configuration's tsquery, from {@link tsquery} or {@link tsqueryAnyOfLexemes}. */
  readonly query: Fragment;
}

export interface LexicalRankedInput {
  /** The columns before the rank (`e.id, e.name`). */
  readonly select: Fragment;
  /** What follows `FROM`, joins included. */
  readonly from: Fragment;
  /** One per configuration; a row matches when any matches, and ranks by the best. */
  readonly documents: readonly LexicalDocument[];
  /** More predicates, ANDed after the match. Starts with neither `AND` nor `WHERE`. */
  readonly where?: Fragment;
  /** Default `ts_rank_cd`. */
  readonly rankFunction?: "ts_rank" | "ts_rank_cd";
  /** The rank's normalization bitmask (0..63), bound. Omitted: the function's default. */
  readonly normalization?: number;
  /** The rank column's name. Default `rank`. */
  readonly rankAs?: string;
  /** Tiebreak after `rank DESC`, such as `e.id`. Omit for none. */
  readonly tiebreak?: Fragment;
  readonly limit: number;
}

/**
 * `SELECT <select>, greatest(rank per document)::float8 AS <rankAs> FROM <from>
 * WHERE (match_1 @@ q_1 OR ...) [AND <where>] ORDER BY <rankAs> DESC[, tiebreak]
 * LIMIT <limit>`. Ask for `limit + 1` and cut with `cutLeg` to learn whether
 * the cap cut the list.
 */
export function lexicalRanked(input: LexicalRankedInput): Fragment {
  if (input.documents.length === 0) throw new Error("rootstock lexical: no documents");
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new Error(`rootstock lexical: limit must be a positive integer, got ${input.limit}`);
  }
  const n = input.normalization;
  if (n !== undefined && (!Number.isInteger(n) || n < 0 || n > 63)) {
    throw new Error(`rootstock lexical: normalization must be an integer 0..63, got ${n}`);
  }
  const rankFunction = input.rankFunction ?? "ts_rank_cd";
  if (rankFunction !== "ts_rank" && rankFunction !== "ts_rank_cd") {
    throw new Error(
      `rootstock lexical: rankFunction must be ts_rank or ts_rank_cd, got ${rankFunction}`,
    );
  }
  const fn = trusted(rankFunction);
  const as = trusted(checkedName("rankAs", input.rankAs ?? "rank"));
  const ranks = input.documents.map((d) =>
    n === undefined
      ? sql`${fn}(${d.rank ?? d.match}, ${d.query})`
      : sql`${fn}(${d.rank ?? d.match}, ${d.query}, ${n}::int)`,
  );
  const matches = input.documents.map((d) => sql`${d.match} @@ ${d.query}`);
  const where = input.where ? sql` AND ${input.where}` : sql``;
  const tiebreak = input.tiebreak ? sql`, ${input.tiebreak}` : sql``;
  return sql`SELECT ${input.select}, greatest(${join(ranks, ", ")})::float8 AS ${as}
  FROM ${input.from}
 WHERE (${join(matches, " OR ")})${where}
 ORDER BY ${as} DESC${tiebreak}
 LIMIT ${input.limit}`;
}

export interface LexicalRun<T> {
  readonly items: readonly T[];
  /** The form that produced `items`. */
  readonly mode: LexicalForm;
}

export interface AllThenAnyOptions {
  /** Default `all-then-any`. */
  readonly prefer?: LexicalPreference;
  /**
   * Asked only when `all` matched nothing: false keeps the empty `all` answer
   * (an app may decide a one- or two-word miss is an honest miss).
   */
  readonly shouldFallBack?: () => boolean | Promise<boolean>;
  /**
   * Makes the `any` run best-effort: when it (or `shouldFallBack`) throws, this
   * is called and the empty `all` answer stands. Without it the error propagates.
   */
  readonly onFallbackError?: (error: unknown) => void;
}

/**
 * Runs `run("all")`, and when that matched nothing, `run("any")`; answers
 * with the form that produced the items. A pinned form runs once.
 */
export async function allThenAny<T>(
  run: (form: LexicalForm) => Promise<readonly T[]>,
  options: AllThenAnyOptions = {},
): Promise<LexicalRun<T>> {
  const prefer = options.prefer ?? "all-then-any";
  if (prefer !== "all-then-any") return { items: await run(prefer), mode: prefer };
  const all = await run("all");
  if (all.length > 0) return { items: all, mode: "all" };
  try {
    if (options.shouldFallBack && !(await options.shouldFallBack())) {
      return { items: all, mode: "all" };
    }
    return { items: await run("any"), mode: "any" };
  } catch (error) {
    if (!options.onFallbackError) throw error;
    options.onFallbackError(error);
    return { items: all, mode: "all" };
  }
}
