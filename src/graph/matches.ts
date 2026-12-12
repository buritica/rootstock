/** The live entities a selection names: listed without a query, or counted up to a cap. */
import type { Sql } from "../db/index.ts";
import { cutLeg, type Fragment, join, type LexicalForm, sql, trusted } from "../retrieval/index.ts";
import { documents, type GraphLegInput, type HitRow, liveEntity, toHit } from "./legs.ts";
import type { Hit } from "./read.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";

/** The kinds and the filter a leg takes (`GraphLegInput`). */
export type EntitySelection = Pick<GraphLegInput, "kinds" | "filter">;

/**
 * The selected entities, in `orderBy` (an expression over `e`, with its
 * direction) and then by id. Each is a hit with no passage and score 0.
 */
export async function listEntities(
  db: Sql,
  input: GraphSpec,
  o: EntitySelection & { readonly limit: number; readonly orderBy?: Fragment },
): Promise<{ readonly items: readonly Hit[]; readonly truncated: boolean }> {
  const order = o.orderBy ? sql`${o.orderBy}, e.id` : sql`e.id`;
  const q = sql`SELECT e.id AS entity_id, e.kind, e.slug, e.name, 0 AS score
  FROM ${trusted(table(graphSpec(input), "entities"))} e
 WHERE ${liveEntity(o)}
 ORDER BY ${order}
 LIMIT ${o.limit + 1}`;
  return cutLeg((await db.unsafe<HitRow>(q.text, q.params)).map(toHit), o.limit);
}

/**
 * How many distinct entities are selected and, with `match`, hold the query in
 * that form in their name and description or in one passage (what the two
 * lexical legs match). Counts to `cap`: `capped` says there are more.
 */
export async function countMatches(
  db: Sql,
  input: GraphSpec,
  o: EntitySelection & {
    readonly cap: number;
    readonly match?: { readonly query: string; readonly form: LexicalForm };
  },
): Promise<{ readonly matched: number; readonly capped: boolean }> {
  const spec = graphSpec(input);
  const E = trusted(table(spec, "entities"));
  const C = trusted(table(spec, "chunks"));
  const { match } = o;
  const holds = (alias: "e" | "c", m: NonNullable<typeof match>) =>
    join(
      documents(spec, alias, m.form, m.query).map((d) => sql`${d.match} @@ ${d.query}`),
      " OR ",
    );
  const selected = sql`SELECT e.id FROM ${E} e WHERE ${liveEntity(o)}`;
  const ids = match
    ? sql`${selected} AND (${holds("e", match)})
      UNION SELECT e.id FROM ${C} c JOIN ${E} e ON e.id = c.entity_id
       WHERE ${liveEntity(o)} AND (${holds("c", match)})`
    : selected;
  const q = sql`SELECT count(*)::int AS n FROM (SELECT id FROM (${ids}) m LIMIT ${o.cap + 1}) capped`;
  const n = Number((await db.unsafe<{ n: number }>(q.text, q.params))[0]?.n ?? 0);
  return { matched: Math.min(n, o.cap), capped: n > o.cap };
}
