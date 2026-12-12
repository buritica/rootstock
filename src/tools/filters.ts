/** Search filters (target §7): named inputs that narrow every leg by a predicate over the entity row. */
import * as z from "zod/v4";
import { type GraphSpec, table } from "../graph/schema.ts";
import { type Fragment, join, sql, type Trusted, trusted } from "../retrieval/index.ts";
import type { Json } from "./envelope.ts";
import { isoDate, sourceInstant } from "./source-date.ts";

export interface SearchFilter {
  /** The input's type; the pack makes it optional. */
  readonly input: z.ZodType<Json>;
  /** The input's description, as the model reads it. */
  readonly describe: string;
  /**
   * The predicate over the entity row (alias `e`) for a value `input` parsed.
   * Put the value through the `sql` tag, which binds it; never `trusted` it.
   */
  where(value: Json): Fragment;
}

/** What a search call's filters came to: each one's value, and all of them as one predicate. */
export interface AppliedFilters {
  readonly values: Readonly<Record<string, Json>>;
  readonly where: Fragment;
}

/** Search inputs no filter may be named after, whether or not the app turned each on. */
const TAKEN = ["query", "kinds", "limit", "offset", "count"];

/** Throws on a filter name search already uses, or one that is not a plain name. */
export function checkFilterNames(filters: Readonly<Record<string, SearchFilter>>): void {
  for (const name of Object.keys(filters)) {
    if (TAKEN.includes(name)) throw new Error(`search: filter "${name}" is a core input`);
    if (!/^[a-z]\w*$/i.test(name)) throw new Error(`search: bad filter name "${name}"`);
  }
}

/** The call's filters, or undefined when it gave none. Throws on one the app did not declare. */
export function appliedFilters(
  declared: Readonly<Record<string, SearchFilter>> = {},
  given: Readonly<Record<string, Json | undefined>> = {},
): AppliedFilters | undefined {
  const values: Record<string, Json> = {};
  const parts: Fragment[] = [];
  for (const [name, value] of Object.entries(given)) {
    if (value === undefined) continue;
    const filter = Object.hasOwn(declared, name) ? declared[name] : undefined;
    if (!filter) throw new Error(`search: no filter "${name}"`);
    values[name] = value;
    parts.push(sql`(${filter.where(value)})`);
  }
  return parts.length === 0 ? undefined : { values, where: join(parts, " AND ") };
}

/** Records that have an active source reference on one of the graph's surfaces. */
export function surfaceFilter(spec: GraphSpec): SearchFilter {
  const refs = trusted(table(spec, "surface_refs"));
  return {
    input: z.enum([...spec.vocabulary.surfaces]),
    describe: "Only records that come from this source.",
    where: (surface: string) =>
      sql`EXISTS (SELECT 1 FROM ${refs} f WHERE f.entity_id = e.id AND f.archived_at IS NULL AND f.surface = ${surface}::text)`,
  };
}

const dateInput = z
  .string()
  .max(40)
  .refine((v) => isoDate(v) !== null && !v.trim().startsWith("0000"), "not an ISO 8601 date");

/**
 * `since` and `until` over the source's own date: pass the expression
 * `PackDeps.sourceDateOf` has. Both ends are included, a day as the whole day
 * in UTC. A record with no date, or with text that is not one, never passes.
 * Needs Postgres 16.
 */
export function dateRangeFilter(sourceDateOf: Fragment | Trusted): {
  readonly since: SearchFilter;
  readonly until: SearchFilter;
} {
  const at = sourceInstant(sourceDateOf);
  const parse = (value: string) => {
    const date = isoDate(value);
    if (date === null) throw new Error("search: not an ISO 8601 date");
    const wholeDay = !date.includes("T");
    const zoned = wholeDay || date.endsWith("Z") ? date : `${date}Z`;
    return { wholeDay, instant: sql`${new Date(zoned).toISOString()}::text::timestamptz` };
  };
  return {
    since: {
      input: dateInput,
      describe:
        "Only records dated on or after this ISO 8601 date, such as 2026-03-01. Undated records are left out.",
      where: (value: string) => sql`${at} >= ${parse(value).instant}`,
    },
    until: {
      input: dateInput,
      describe:
        "Only records dated on or before this ISO 8601 date, such as 2026-03-31. Undated records are left out.",
      where: (value: string) => {
        const { wholeDay, instant } = parse(value);
        return wholeDay ? sql`${at} < ${instant} + interval '24 hours'` : sql`${at} <= ${instant}`;
      },
    },
  };
}
