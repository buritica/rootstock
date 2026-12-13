/** What a claim rests on: finding its quote, and the evidence on the edges it writes. */
import type { Sql, Transactor, TxSql } from "../db/index.ts";
import type { Anchor } from "../graph/chunkers.ts";
import { type GraphSpec, graphSpec, table } from "../graph/schema.ts";
import type { WriteOp, WriteUnit } from "../graph/write.ts";

/**
 * Where a claim rests: the chunk, its exact quote (and where the quote sits
 * in the chunk), the chunk's anchor, and who proposed and verified it.
 * Stored on every edge the claim writes, under
 * `attrs["evidence:<extractor name>:<entity>:<idx>"]`: one per extractor and
 * chunk, so when two claims of one chunk write the same edge the last one's
 * quote is kept.
 */
export interface Evidence {
  readonly entityId: string;
  readonly idx: number;
  readonly quote: string;
  readonly quoteStart: number;
  readonly anchor: Anchor | null;
  /** The extractor's name and version. */
  readonly extractor: string;
  readonly version: string;
  readonly verified: boolean;
}

/** Whitespace runs to one space, lowercased: how a quote is found in its chunk. */
function folded(s: string): { text: string; map: number[] } {
  const map: number[] = [];
  let text = "";
  let space = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (/\s/.test(ch)) {
      if (!space && text !== "") {
        text += " ";
        map.push(i);
      }
      space = true;
      continue;
    }
    space = false;
    // Some characters lowercase to two ("İ"): each maps back to the same place.
    const low = ch.toLowerCase();
    text += low;
    for (let n = 0; n < low.length; n++) map.push(i);
  }
  return { text: text.trimEnd(), map };
}

/** Where `quote` sits in `text` (spacing and case aside), as a UTF-16 offset, or -1. */
export function findQuote(text: string, quote: string): number {
  const q = folded(quote).text;
  if (q === "") return -1;
  const t = folded(text);
  const at = t.text.indexOf(q);
  return at < 0 ? -1 : (t.map[at] ?? -1);
}

const evidenceKey = (name: string, entityId: string, idx: number) =>
  `evidence:${name}:${entityId}:${idx}`;

type RelateOp = Extract<WriteOp, { op: "relate" }>;

interface EdgeRow {
  s_kind: string;
  s_slug: string;
  t_kind: string;
  t_slug: string;
  rel_type: string;
}

const EDGE_COLUMNS =
  "s.kind AS s_kind, s.slug AS s_slug, t.kind AS t_kind, t.slug AS t_slug, r.rel_type";

/** Active edges between live entities, as the FROM of a read that filters them. */
const liveEdges = (spec: GraphSpec) => `${table(spec, "relationships")} r
       JOIN ${table(spec, "entities")} s ON s.id = r.source_id AND s.archived_at IS NULL
       JOIN ${table(spec, "entities")} t ON t.id = r.target_id AND t.archived_at IS NULL`;

/**
 * Keeps the edges the write unit still takes: it refuses a kind or edge type
 * the app has since dropped from its vocabulary, and one such edge would end
 * every pass. `$2` is `termsOf(spec)`.
 */
const KNOWN_TERMS = `($2::text::jsonb -> 'edges') ? r.rel_type
        AND ($2::text::jsonb -> 'kinds') ? s.kind AND ($2::text::jsonb -> 'kinds') ? t.kind`;
const termsOf = ({ vocabulary: { kinds, edges } }: GraphSpec) => JSON.stringify({ kinds, edges });

const rowOf = (op: RelateOp): EdgeRow => ({
  s_kind: op.source.kind,
  s_slug: op.source.slug,
  t_kind: op.target.kind,
  t_slug: op.target.slug,
  rel_type: op.relType,
});
const edgeId = (e: EdgeRow) => JSON.stringify([e.s_kind, e.s_slug, e.t_kind, e.t_slug, e.rel_type]);

const unsetOp = (e: EdgeRow, keys: readonly string[]): WriteOp => ({
  op: "relate",
  source: { kind: e.s_kind, slug: e.s_slug },
  target: { kind: e.t_kind, slug: e.t_slug },
  relType: e.rel_type,
  attrsUnset: keys,
});

/**
 * Applies `unsets` and then `ops` in one call, so the transaction takes one
 * sorted lock set (the write unit's protocol). An unset that created its edge
 * met one archived since it was read: refused, which rolls the write back.
 */
async function applyWithUnsets(
  tx: TxSql,
  unit: WriteUnit,
  actor: string,
  unsets: readonly WriteOp[],
  ops: readonly WriteOp[],
): Promise<void> {
  const all = [...unsets, ...ops];
  if (all.length === 0) return;
  const results = await unit.apply(tx, actor, all);
  if (results.slice(0, unsets.length).some((r) => r.change === "created"))
    throw new Error("extract: an edge was archived while its evidence was taken back; try again");
}

/** An accepted claim's ops, and the evidence for them. */
export interface SupportedOps {
  readonly ops: readonly WriteOp[];
  readonly evidence: Evidence;
}

/**
 * Writes one chunk's accepted claims: every relate op gets the claim's
 * evidence, and the chunk's evidence (this extractor's only) comes off the
 * edges it no longer supports. An edge that was there before and extraction
 * did not write keeps that: it gets evidence, never the `extracted` mark.
 */
export async function writeClaims(
  tx: TxSql,
  spec: GraphSpec,
  unit: WriteUnit,
  actor: string,
  from: { readonly name: string; readonly entityId: string; readonly idx: number },
  claims: readonly SupportedOps[],
): Promise<void> {
  const key = evidenceKey(from.name, from.entityId, from.idx);
  const asserted = claims
    .flatMap((c) => c.ops)
    .filter((op): op is RelateOp => op.op === "relate")
    .map(rowOf);
  // ponytail: reads every active edge per chunk; add a GIN index on relationships.attrs when that read passes 50 ms
  const holding = await tx.unsafe<EdgeRow>(
    `SELECT ${EDGE_COLUMNS} FROM ${liveEdges(spec)}
      WHERE r.archived_at IS NULL AND r.attrs ? $1 AND ${KNOWN_TERMS}`,
    [key, termsOf(spec)],
  );
  const notOurs = await tx.unsafe<EdgeRow>(
    `SELECT ${EDGE_COLUMNS} FROM ${liveEdges(spec)}
       JOIN jsonb_to_recordset($1::text::jsonb)
            AS x(s_kind text, s_slug text, t_kind text, t_slug text, rel_type text)
         ON x.s_kind = s.kind AND x.s_slug = s.slug AND x.t_kind = t.kind AND x.t_slug = t.slug
        AND x.rel_type = r.rel_type
      WHERE r.archived_at IS NULL AND NOT (r.attrs ? 'extracted')`,
    [JSON.stringify(asserted)],
  );
  const kept = new Set(asserted.map(edgeId));
  const foreign = new Set(notOurs.map(edgeId));
  const unsets = holding.filter((e) => !kept.has(edgeId(e))).map((e) => unsetOp(e, [key]));
  const ops = claims.flatMap(({ ops, evidence }) =>
    ops.map((op): WriteOp => {
      if (op.op !== "relate") return op;
      const mark = foreign.has(edgeId(rowOf(op))) ? {} : { extracted: true };
      return { ...op, attrsMode: "merge", attrs: { ...op.attrs, ...mark, [key]: evidence } };
    }),
  );
  await applyWithUnsets(tx, unit, actor, unsets, ops);
}

/**
 * Takes back this extractor's evidence from chunks that are gone (a document
 * that got shorter, or was deleted): no chunk is due for it, so no claim
 * write would. At most `limit` edges; answers how many it changed.
 */
export async function takeBackLost(
  db: Transactor,
  spec: GraphSpec,
  unit: WriteUnit,
  actor: string,
  name: string,
  limit: number,
): Promise<number> {
  const lost = await db.sql.unsafe<EdgeRow & { keys: string }>(
    `WITH held AS MATERIALIZED (
       SELECT r.id, ${EDGE_COLUMNS}, k
         FROM ${liveEdges(spec)} CROSS JOIN LATERAL jsonb_object_keys(r.attrs) k
        WHERE r.archived_at IS NULL AND starts_with(k, $1) AND ${KNOWN_TERMS})
     SELECT s_kind, s_slug, t_kind, t_slug, rel_type, jsonb_agg(k)::text AS keys
       FROM held h
      WHERE NOT EXISTS (SELECT 1 FROM ${table(spec, "chunks")} c
                         WHERE c.entity_id = split_part(h.k, ':', 3)::uuid
                           AND c.idx = split_part(h.k, ':', 4)::int)
      GROUP BY h.id, s_kind, s_slug, t_kind, t_slug, rel_type
      ORDER BY h.id LIMIT $3`,
    [`evidence:${name}:`, termsOf(spec), limit],
  );
  if (lost.length === 0) return 0;
  const unsets = lost.map((e) => unsetOp(e, JSON.parse(e.keys) as string[]));
  await db.begin((tx) => applyWithUnsets(tx, unit, actor, unsets, []));
  return lost.length;
}

/**
 * Active edges extraction created that no chunk supports any more, for the
 * app to review or archive. An edge something else made is never listed.
 */
export async function unsupportedClaimEdges(
  sql: Sql,
  input: GraphSpec,
  limit = 100,
): Promise<{ id: string; relType: string; sourceId: string; targetId: string }[]> {
  const spec = graphSpec(input);
  const rows = await sql.unsafe<{
    id: string;
    rel_type: string;
    source_id: string;
    target_id: string;
  }>(
    `SELECT id, rel_type, source_id, target_id FROM ${table(spec, "relationships")}
      WHERE archived_at IS NULL AND attrs->>'extracted' = 'true'
        AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(attrs) k WHERE k LIKE 'evidence:%')
      ORDER BY id LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: r.id,
    relType: r.rel_type,
    sourceId: r.source_id,
    targetId: r.target_id,
  }));
}
