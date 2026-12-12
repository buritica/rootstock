/** `sourceDate` on citations: the app's own date expression, read once per answer. */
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

/** `citations`, each with its entity's `sourceDate` when the app passed `sourceDateOf`; otherwise as they came. */
export async function withSourceDates(
  d: PackDeps,
  citations: readonly Citation[],
): Promise<readonly Citation[]> {
  if (d.sourceDateOf === undefined || citations.length === 0) return citations;
  const ids = JSON.stringify([...new Set(citations.map((c) => c.entityId))]);
  // Through jsonb, a timestamptz or date comes back ISO whatever the session's DateStyle.
  const q = sql`SELECT e.id::text AS id, to_jsonb(${d.sourceDateOf}) #>> '{}' AS source_date
    FROM ${trusted(table(d.spec, "entities"))} e
   WHERE e.id IN (SELECT (jsonb_array_elements_text(${ids}::text::jsonb))::uuid)`;
  const rows = await d.sql.unsafe<{ id: string; source_date: string | null }>(q.text, [
    ...q.params,
  ]);
  const dates = new Map(rows.map((r) => [r.id, isoDate(r.source_date)]));
  return citations.map((c) => ({ ...c, sourceDate: dates.get(c.entityId) ?? null }));
}
