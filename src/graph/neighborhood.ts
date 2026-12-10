/**
 * The graph reads around one entity (target §6): `neighborhood` (the walk),
 * `incidentEdges` (one hop, capped per edge type) and `contextPack` (the
 * entity, its body cut to a limit, what surrounds it and its sources).
 * Archived entities and edges are never served, at any hop. Every function
 * takes the autocommit `Sql` (or a transaction's) and runs read-only.
 */
import type { Sql } from "../db/index.ts";
import { type Fragment, sql, type Trusted, trusted } from "../retrieval/index.ts";
import { type Citation, citationsFor, type EntityView } from "./read.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";
import { iso, parseJson } from "./sql.ts";
import type { EntityKey } from "./write.ts";

type Attrs = EntityView["attrs"];

export interface NeighborhoodNode {
  readonly id: string;
  readonly kind: string;
  readonly slug: string;
  readonly name: string;
  /** Hops from the root: 0 is the root itself. */
  readonly distance: number;
  /** Only the keys asked for in `nodeAttrs` that the node's attrs hold. */
  readonly attrs: Attrs;
}

export interface NeighborhoodEdge {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly relType: string;
  readonly role: string | null;
  readonly attrs: Attrs;
}

export interface Neighborhood {
  readonly rootId: string;
  /** Distance, then slug, then id: the root first and the nearest hops kept. */
  readonly nodes: readonly NeighborhoodNode[];
  /** Every active edge between two kept nodes, oldest first. */
  readonly edges: readonly NeighborhoodEdge[];
  /** True when more nodes were in reach than `maxNodes` kept. */
  readonly truncated: boolean;
}

export interface NeighborhoodOptions {
  readonly depth: 1 | 2;
  /** Nodes kept, the root included. */
  readonly maxNodes: number;
  /** attrs keys copied onto each node (a subtype, a date). Default none. */
  readonly nodeAttrs?: readonly string[];
}

/** The ids as a uuid set, bound as one JSON array. */
function inIds(values: readonly string[]): Fragment {
  return sql`(SELECT (jsonb_array_elements_text(${JSON.stringify(values)}::text::jsonb))::uuid)`;
}

/** `alias.attrs` narrowed to the keys in the JSON array `keys`, as text. */
function pickedAttrs(alias: string, keys: string): Fragment {
  const a = trusted(alias);
  return sql`(SELECT coalesce(jsonb_object_agg(k, ${a}.attrs -> k) FILTER (WHERE ${a}.attrs ? k), '{}'::jsonb)
                FROM jsonb_array_elements_text(${keys}::text::jsonb) k)::text`;
}

function checkKeys(where: string, keys: readonly string[] | undefined): string {
  for (const k of keys ?? []) {
    if (typeof k !== "string" || k === "")
      throw new Error(`${where}: attrs keys are non-empty strings`);
  }
  return JSON.stringify(keys ?? []);
}

type NodeRow = { id: string; kind: string; slug: string; name: string; attrs: string };

/**
 * The root plus every node within `depth` hops, following active edges in
 * both directions (an edge is a fact about both its ends), and the edges
 * among them. The kept nodes are the first `maxNodes` by distance, then slug,
 * then id, so the root and the nearest hops survive a cut and a second call
 * keeps the same ones. `edges` is the induced subgraph over the kept nodes,
 * including an edge between two nodes at the last hop that the walk never
 * crossed. Each hop reads at most `maxNodes + 1` nodes; a hub's edges are
 * scanned in the database, never returned. A root that is archived or
 * missing answers no nodes.
 */
export async function neighborhood(
  db: Sql,
  input: GraphSpec,
  rootId: string,
  opts: NeighborhoodOptions,
): Promise<Neighborhood> {
  const spec = graphSpec(input);
  if (opts.depth !== 1 && opts.depth !== 2) throw new Error("neighborhood: depth is 1 or 2");
  if (!Number.isInteger(opts.maxNodes) || opts.maxNodes < 1) {
    throw new Error("neighborhood: maxNodes is a positive integer");
  }
  const keys = checkKeys("neighborhood", opts.nodeAttrs);
  const E = trusted(table(spec, "entities"));
  const R = trusted(table(spec, "relationships"));
  const rootQ = sql`SELECT id, kind, slug, name, ${pickedAttrs("e", keys)} AS attrs
       FROM ${E} e WHERE e.id = ${rootId}::uuid AND e.archived_at IS NULL`;
  const [root] = await db.unsafe<NodeRow>(rootQ.text, rootQ.params);
  if (!root) return { rootId, nodes: [], edges: [], truncated: false };
  const nodes: NeighborhoodNode[] = [toNode(root, 0)];
  const seen = new Set([root.id]);
  let frontier = [root.id];
  let truncated = false;
  for (let d = 1; d <= opts.depth && frontier.length > 0 && !truncated; d++) {
    const room = opts.maxNodes - nodes.length;
    // One past the room left, so "there was more" is read off the rows.
    // ponytail: sorts every neighbor of the frontier (a hub's whole fan-in) to keep the first by slug; bound it if this read passes 100 ms p95 on a hub
    const hop = sql`WITH near AS (
         SELECT r.target_id AS id FROM ${R} r WHERE r.archived_at IS NULL AND r.source_id IN ${inIds(frontier)}
         UNION
         SELECT r.source_id FROM ${R} r WHERE r.archived_at IS NULL AND r.target_id IN ${inIds(frontier)})
       SELECT e.id, e.kind, e.slug, e.name, ${pickedAttrs("e", keys)} AS attrs
         FROM near JOIN ${E} e ON e.id = near.id AND e.archived_at IS NULL
        WHERE e.id NOT IN ${inIds([...seen])}
        ORDER BY e.slug, e.id LIMIT ${room + 1}`;
    const rows = await db.unsafe<NodeRow>(hop.text, hop.params);
    if (rows.length > room) truncated = true;
    frontier = [];
    for (const row of rows.slice(0, room)) {
      seen.add(row.id);
      frontier.push(row.id);
      nodes.push(toNode(row, d));
    }
  }
  return { rootId, nodes, edges: await edgesAmong(db, R, [...seen]), truncated };
}

function toNode(row: NodeRow, distance: number): NeighborhoodNode {
  return {
    id: row.id,
    kind: row.kind,
    slug: row.slug,
    name: row.name,
    distance,
    attrs: parseJson(row.attrs),
  };
}

async function edgesAmong(db: Sql, R: Trusted, nodeIds: string[]): Promise<NeighborhoodEdge[]> {
  const q = sql`SELECT r.id, r.source_id, r.target_id, r.rel_type, r.role, r.attrs::text AS attrs FROM ${R} r
      WHERE r.archived_at IS NULL AND r.source_id IN ${inIds(nodeIds)} AND r.target_id IN ${inIds(nodeIds)}
      ORDER BY r.created_at, r.id`;
  const rows = await db.unsafe<{
    id: string;
    source_id: string;
    target_id: string;
    rel_type: string;
    role: string | null;
    attrs: string;
  }>(q.text, q.params);
  return rows.map((r) => ({
    id: r.id,
    sourceId: r.source_id,
    targetId: r.target_id,
    relType: r.rel_type,
    role: r.role,
    attrs: parseJson(r.attrs),
  }));
}

export type Direction = "out" | "in";

export interface IncidentEdge {
  readonly id: string;
  readonly relType: string;
  /** `out`: the entity is the edge's source. */
  readonly direction: Direction;
  readonly role: string | null;
  readonly attrs: Attrs;
  readonly createdAt: string;
  readonly neighbor: {
    readonly id: string;
    readonly kind: string;
    readonly slug: string;
    readonly name: string;
    /** Only the keys asked for in `neighborAttrs` that the neighbor's attrs hold. */
    readonly attrs: Attrs;
  };
}

/**
 * How one direction's edges are grouped and cut. Each fragment is SQL over
 * the edge `r` and the neighbor `e`, and runs inside a window over that one
 * direction's edges.
 */
export interface IncidentRank {
  /** A group key added after the edge type. */
  readonly partition?: Fragment;
  /** Sort keys placed before the default newest first (`r.created_at DESC, r.id`). */
  readonly order?: Fragment;
  /** The group's cap, an integer expression, in place of `perGroup`. */
  readonly cap?: Fragment;
}

export interface IncidentOptions {
  /** Edges kept per edge type and direction, newest first. */
  readonly perGroup: number;
  readonly neighborAttrs?: readonly string[];
  /** The app's own grouping and order, per direction. */
  readonly rank?: (direction: Direction) => IncidentRank;
}

/**
 * The entity's own edges, one hop, both directions: outgoing first, then
 * incoming, each in edge type order and, within a type, in the group's
 * order. A hub never loads its whole fan-in: each group is cut in SQL.
 * An edge to an archived neighbor is left out. Null when the entity is
 * archived or missing.
 */
export async function incidentEdges(
  db: Sql,
  input: GraphSpec,
  entityId: string,
  opts: IncidentOptions,
): Promise<IncidentEdge[] | null> {
  const spec = graphSpec(input);
  if (!Number.isInteger(opts.perGroup) || opts.perGroup < 1) {
    throw new Error("incidentEdges: perGroup is a positive integer");
  }
  const keys = checkKeys("incidentEdges", opts.neighborAttrs);
  const E = trusted(table(spec, "entities"));
  const R = trusted(table(spec, "relationships"));
  const [root] = await db.unsafe<{ id: string }>(
    `SELECT id FROM ${table(spec, "entities")} WHERE id = $1::uuid AND archived_at IS NULL`,
    [entityId],
  );
  if (!root) return null;
  const out: IncidentEdge[] = [];
  // ponytail: a self-loop edge is listed twice (out and in); dedupe here if an app ever writes self-loops
  for (const direction of ["out", "in"] as const) {
    const [self, other] =
      direction === "out" ? ["source_id", "target_id"] : ["target_id", "source_id"];
    const rank = opts.rank?.(direction) ?? {};
    const partition = rank.partition ? sql`, ${rank.partition}` : sql``;
    const order = rank.order ? sql`${rank.order}, ` : sql``;
    const cap = rank.cap ?? sql`${opts.perGroup}::int`;
    const f = sql`
      SELECT id, rel_type, role, attrs, created_at, n_id, n_kind, n_slug, n_name, n_attrs FROM (
        SELECT r.id, r.rel_type, r.role, r.attrs::text AS attrs, ${trusted(iso("r.created_at"))} AS created_at,
               e.id AS n_id, e.kind AS n_kind, e.slug AS n_slug, e.name AS n_name,
               ${pickedAttrs("e", keys)} AS n_attrs,
               row_number() OVER (PARTITION BY r.rel_type${partition}
                                  ORDER BY ${order}r.created_at DESC, r.id) AS rn,
               (${cap}) AS cap
          FROM ${R} r JOIN ${E} e ON e.id = r.${trusted(other)} AND e.archived_at IS NULL
         WHERE r.${trusted(self)} = ${entityId}::uuid AND r.archived_at IS NULL
      ) ranked
      WHERE rn <= cap ORDER BY rel_type, rn, id`;
    const rows = await db.unsafe<{
      id: string;
      rel_type: string;
      role: string | null;
      attrs: string;
      created_at: string;
      n_id: string;
      n_kind: string;
      n_slug: string;
      n_name: string;
      n_attrs: string;
    }>(f.text, f.params);
    for (const r of rows) {
      out.push({
        id: r.id,
        relType: r.rel_type,
        direction,
        role: r.role,
        attrs: parseJson(r.attrs),
        createdAt: r.created_at,
        neighbor: {
          id: r.n_id,
          kind: r.n_kind,
          slug: r.n_slug,
          name: r.n_name,
          attrs: parseJson(r.n_attrs),
        },
      });
    }
  }
  return out;
}

export interface ContextPack<H = Neighborhood> {
  /** `body` cut to `maxBodyChars` characters (code points). */
  readonly entity: EntityView;
  readonly bodyTruncated: boolean;
  /** The body's whole length in characters, cut or not. */
  readonly bodyLength: number;
  readonly neighborhood: H;
  readonly citations: readonly Citation[];
}

export interface ContextPackOptions<H> {
  readonly maxBodyChars: number;
  /**
   * What surrounds the entity. Default: its depth-1 `neighborhood` capped at
   * `maxNodes`. An app with its own one-hop read (`incidentEdges` with its
   * caps) passes it here.
   */
  readonly around?: (entityId: string) => Promise<H>;
  readonly maxNodes?: number;
}

/**
 * One entity (active only), its body cut in the database to `maxBodyChars`,
 * what surrounds it and its sources. Null when the entity is archived or
 * missing. Without `around`, `maxNodes` is required and the surroundings are
 * the depth-1 `neighborhood`.
 */
export async function contextPack(
  db: Sql,
  input: GraphSpec,
  key: EntityKey | { id: string },
  opts: ContextPackOptions<Neighborhood> & { readonly around?: undefined },
): Promise<ContextPack<Neighborhood> | null>;
export async function contextPack<H>(
  db: Sql,
  input: GraphSpec,
  key: EntityKey | { id: string },
  opts: ContextPackOptions<H> & { readonly around: (entityId: string) => Promise<H> },
): Promise<ContextPack<H> | null>;
export async function contextPack<H>(
  db: Sql,
  input: GraphSpec,
  key: EntityKey | { id: string },
  opts: ContextPackOptions<H>,
): Promise<ContextPack<H | Neighborhood> | null> {
  const spec = graphSpec(input);
  if (!Number.isInteger(opts.maxBodyChars) || opts.maxBodyChars < 0) {
    throw new Error("contextPack: maxBodyChars is a non-negative integer");
  }
  const { maxNodes } = opts;
  if (!opts.around && maxNodes === undefined) {
    throw new Error("contextPack: maxNodes or around is required");
  }
  const around =
    opts.around ??
    ((id: string) => neighborhood(db, spec, id, { depth: 1, maxNodes: maxNodes as number }));
  const byId = "id" in key;
  const [row] = await db.unsafe<{
    id: string;
    kind: string;
    slug: string;
    name: string;
    description: string | null;
    body: string | null;
    body_length: number | null;
    attrs: string;
    updated_at: string;
  }>(
    `SELECT id, kind, slug, name, description, left(body, $3) AS body, length(body) AS body_length,
            attrs::text AS attrs, ${iso("updated_at")} AS updated_at
       FROM ${table(spec, "entities")}
      WHERE archived_at IS NULL AND ${byId ? "id = $1::uuid AND $2::text IS NULL" : "kind = $2 AND slug = $1"}`,
    byId ? [key.id, null, opts.maxBodyChars] : [key.slug, key.kind, opts.maxBodyChars],
  );
  if (!row) return null;
  const bodyLength = Number(row.body_length ?? 0);
  const [hood, citations] = await Promise.all([around(row.id), citationsFor(db, spec, [row.id])]);
  return {
    entity: {
      id: row.id,
      kind: row.kind,
      slug: row.slug,
      name: row.name,
      description: row.description,
      body: row.body,
      attrs: parseJson(row.attrs),
      updatedAt: row.updated_at,
    },
    bodyTruncated: bodyLength > opts.maxBodyChars,
    bodyLength,
    neighborhood: hood,
    citations,
  };
}
