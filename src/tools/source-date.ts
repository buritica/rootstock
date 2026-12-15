/** `sourceDate` and `sourceAuthor` on citations: the app's own expressions, read once per answer. */
import type { Citation } from "../graph/read.ts";
import { table } from "../graph/schema.ts";
import { type Fragment, sql, type Trusted, trusted } from "../retrieval/index.ts";
import type { PackDeps } from "./index.ts";

const DATE = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(Z|[+-]\d\d(?::?\d\d)?)?)?$/;

/**
 * `value` as ISO 8601, or null when it is not a date: a day stays a day, a
 * time with an offset becomes UTC, one without keeps its local form. Nothing
 * else passes, so ingested text cannot reach an answer through this field.
 */
export function isoDate(value: string | null): string | null {
  const m = DATE.exec(value?.trim() ?? "");
  if (!m?.[1]) return null;
  const [, day, time, zone] = m;
  const local = time === undefined ? day : `${day}T${time}`;
  const offset = zone?.replace(/^([+-]\d\d):?(\d\d)?$/, (_, h, min = "00") => `${h}:${min}`);
  const at = new Date(time === undefined ? `${day}T00:00Z` : `${local}${offset ?? "Z"}`);
  // A day the calendar lacks (February 30) rolls over or does not parse.
  const exists = new Date(`${day}T00:00Z`);
  if (Number.isNaN(at.getTime()) || Number.isNaN(exists.getTime())) return null;
  if (exists.toISOString().slice(0, 10) !== day) return null;
  return offset === undefined ? local : at.toISOString();
}

/**
 * `expr` (over the entity row `e`) as a timestamptz to compare and sort by:
 * null when it is not a date, a time without an offset read as UTC. The text
 * is checked before it is cast, so one bad row cannot fail the query. Needs
 * Postgres 16 (`pg_input_is_valid`).
 */
export function sourceInstant(expr: Fragment | Trusted): Fragment {
  return sql`(SELECT CASE
      WHEN d !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?)?$' THEN NULL
      WHEN NOT pg_input_is_valid(d, 'timestamptz') THEN NULL
      WHEN d ~ ':.*(Z|[+-][0-9:]+)$' THEN d::timestamptz
      ELSE d::timestamp AT TIME ZONE 'UTC'
    END FROM (SELECT btrim(to_jsonb(${expr}) #>> '{}') AS d) source_date)`;
}

/** The longest `sourceAuthor` an answer carries; a longer one is cut. */
export const SOURCE_AUTHOR_MAX_CHARS = 200;

/** How much of an author is read, in SQL and in code: a few times the cap. */
const AUTHOR_READ_CHARS = SOURCE_AUTHOR_MAX_CHARS * 4;

/**
 * `value` as one line of at most {@link SOURCE_AUTHOR_MAX_CHARS} characters,
 * or null when nothing is left: runs of control characters, format characters
 * (bidi, zero-width, tag) and white space become one space. Only the first
 * few times the cap in code units is read. It is still the source's own text:
 * an answer lists `citations[].sourceAuthor` among its untrusted fields.
 */
export function oneLineAuthor(value: string | null): string | null {
  // Bounded before the spread; a cut that leaves half a surrogate pair drops it.
  const head = (value ?? "").slice(0, AUTHOR_READ_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
  const line = head.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  if (line === "") return null;
  // ponytail: cut by code point, so a ZWJ emoji or a letter's combining marks can split at the cap; cut by grapheme (Intl.Segmenter) when an app reports a broken author
  return [...line].slice(0, SOURCE_AUTHOR_MAX_CHARS).join("").trim();
}

/** What {@link withSourceFacts} needs: the pack's database and the app's two expressions. */
export type SourceFactsDeps = Pick<PackDeps, "sql" | "spec" | "sourceDateOf" | "sourceAuthorOf">;

/**
 * `citations`, each with its entity's `sourceDate` when the app passed
 * `sourceDateOf` and its `sourceAuthor` when it passed `sourceAuthorOf`;
 * otherwise as they came. One read for both. An app whose own tool builds its
 * citations (`citationsFor`, `shapeCitations`) calls this to answer what the
 * pack's tools answer, and lists `citations[].sourceAuthor` as untrusted
 * ({@link sourceFactFields}).
 */
export async function withSourceFacts<C extends Citation>(
  d: SourceFactsDeps,
  citations: readonly C[],
): Promise<readonly C[]> {
  const { sourceDateOf: dateOf, sourceAuthorOf: authorOf } = d;
  if ((dateOf === undefined && authorOf === undefined) || citations.length === 0) return citations;
  const ids = JSON.stringify([...new Set(citations.map((c) => c.entityId))]);
  // Both go through jsonb: a timestamptz or date comes back ISO whatever the
  // session's DateStyle, and an author that is not a JSON string (an object,
  // an array, a number) comes back as its JSON text, so a misconfigured
  // expression shows in answers. The author is cut in SQL to the JS pre-slice.
  const date = dateOf === undefined ? sql`NULL` : sql`to_jsonb(${dateOf}) #>> '{}'`;
  const author =
    authorOf === undefined
      ? sql`NULL`
      : sql`left(to_jsonb(${authorOf}) #>> '{}', ${trusted(String(AUTHOR_READ_CHARS))})`;
  // ponytail: one statement for both, so an app's broken expression fails every citing answer; read them apart when an app reports one expression taking the other down
  const q = sql`SELECT e.id::text AS id, ${date} AS source_date, ${author} AS source_author
    FROM ${trusted(table(d.spec, "entities"))} e
   WHERE e.id IN (SELECT (jsonb_array_elements_text(${ids}::text::jsonb))::uuid)`;
  const rows = await d.sql.unsafe<{
    id: string;
    source_date: string | null;
    source_author: string | null;
  }>(q.text, [...q.params]);
  const facts = new Map(
    rows.map((r) => [
      r.id,
      { date: isoDate(r.source_date), author: oneLineAuthor(r.source_author) },
    ]),
  );
  return citations.map((c) => {
    const f = facts.get(c.entityId);
    return {
      ...c,
      ...(dateOf === undefined ? {} : { sourceDate: f?.date ?? null }),
      ...(authorOf === undefined ? {} : { sourceAuthor: f?.author ?? null }),
    };
  });
}

/** The untrusted paths the source facts add to an answer: `citations[].sourceAuthor` when the app passed `sourceAuthorOf`. */
export const sourceFactFields = (d: Pick<PackDeps, "sourceAuthorOf">): string[] =>
  d.sourceAuthorOf === undefined ? [] : ["citations[].sourceAuthor"];
