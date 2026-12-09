/**
 * The default reads (target §6): search, read, neighborhood, context pack,
 * resolve and history, over the target schema. Archived rows are never
 * served. Every function takes the autocommit `Sql` and runs read-only.
 */
import type { Sql } from "../db/index.ts";
import { reciprocalRankFusion } from "../retrieval/index.ts";
import type { Embedder } from "./chunks.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";
import { iso, parseJson } from "./sql.ts";
import type { EntityKey } from "./write.ts";

export interface Passage {
  readonly idx: number;
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
}

export interface Hit {
  readonly entityId: string;
  readonly kind: string;
  readonly slug: string;
  readonly name: string;
  /** Comparable only within its own leg. */
  readonly score: number;
  readonly passage?: Passage;
}

export interface Citation {
  readonly entityId: string;
  readonly surface: string;
  readonly nativeId: string;
  readonly url: string | null;
  readonly snapshotAsOf: string | null;
  readonly ingestedAt: string;
}

export interface SearchOptions {
  readonly limit: number;
  readonly kinds?: readonly string[];
  /**
   * `all-then-any` (default): every word must match, and when nothing does,
   * any word is enough; the result says which ran. `all` and `any` pin one form.
   */
  readonly lexical?: "all-then-any" | "all" | "any";
  /** null: no vector leg. */
  readonly embedder: Embedder | null;
  /**
   * Called when the query could not be embedded (the embedder threw or
   * returned a non-finite vector); the search answers lexically and reports
   * `queryEmbedded: false`. Log it: a revoked key looks exactly like this.
   */
  readonly onEmbedError?: (error: unknown) => void;
}

export interface SearchResult {
  /** One ranked list per leg, never merged into one score. */
  readonly legs: Readonly<Record<string, readonly Hit[]>>;
  /** Reciprocal rank fusion over the legs, by entity. */
  readonly fused: readonly Hit[];
  readonly truncated: Readonly<Record<string, boolean>>;
  /** The lexical form each lexical leg ran: `any` is the weaker signal. */
  readonly lexicalMode: Readonly<Record<string, "all" | "any">>;
  readonly coverage: {
    readonly chunks: number;
    readonly embedded: number;
    /** null when there is no vector leg; false when the query could not be embedded. */
    readonly queryEmbedded: boolean | null;
  };
}

function tsq(config: string, form: "all" | "any", param: string): string {
  const q = `plainto_tsquery('${config}'::regconfig, ${param})`;
  return form === "all" ? q : `replace(${q}::text, '&', '|')::tsquery`;
}

function tsQuery(spec: GraphSpec, alias: string, form: "all" | "any", param: string): string {
  return spec.languages
    .map((l) => `${alias}.tsv_${l.code} @@ ${tsq(l.config, form, param)}`)
    .join(" OR ");
}

function tsRank(spec: GraphSpec, alias: string, form: "all" | "any", param: string): string {
  return `greatest(${spec.languages
    .map((l) => `ts_rank_cd(${alias}.tsv_${l.code}, ${tsq(l.config, form, param)})`)
    .join(", ")})`;
}

/** `body` cut to `max` characters, and whether it was cut. */
export function truncateBody(
  body: string | null,
  max: number,
): { body: string | null; cut: boolean } {
  return body !== null && body.length > max
    ? { body: body.slice(0, max), cut: true }
    : { body, cut: false };
}

type HitRow = {
  entity_id: string;
  kind: string;
  slug: string;
  name: string;
  score: number;
  idx?: number | null;
  text?: string | null;
  char_start?: number | null;
  char_end?: number | null;
};

function toHit(r: HitRow): Hit {
  return {
    entityId: r.entity_id,
    kind: r.kind,
    slug: r.slug,
    name: r.name,
    score: Number(r.score),
    ...(r.idx == null
      ? {}
      : {
          passage: {
            idx: r.idx,
            text: r.text ?? "",
            charStart: r.char_start ?? 0,
            charEnd: r.char_end ?? 0,
          },
        }),
  };
}

export async function search(
  sql: Sql,
  input: GraphSpec,
  query: string,
  opts: SearchOptions,
): Promise<SearchResult> {
  const spec = graphSpec(input);
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  const V = table(spec, "chunk_embeddings");
  const pref = opts.lexical ?? "all-then-any";
  const kinds = JSON.stringify(opts.kinds ?? []);
  const kindFilter =
    "(jsonb_array_length($2::text::jsonb) = 0 OR e.kind IN (SELECT jsonb_array_elements_text($2::text::jsonb)))";
  const take = opts.limit + 1;
  const statements = {
    entities: (form: "all" | "any") =>
      `SELECT e.id AS entity_id, e.kind, e.slug, e.name, ${tsRank(spec, "e", form, "$1")}::float8 AS score
         FROM ${E} e WHERE e.archived_at IS NULL AND (${tsQuery(spec, "e", form, "$1")}) AND ${kindFilter}
        ORDER BY score DESC, e.id LIMIT $3`,
    passages: (form: "all" | "any") =>
      `SELECT e.id AS entity_id, e.kind, e.slug, e.name, ${tsRank(spec, "c", form, "$1")}::float8 AS score,
              c.idx, c.text, c.char_start, c.char_end
         FROM ${C} c JOIN ${E} e ON e.id = c.entity_id
        WHERE e.archived_at IS NULL AND (${tsQuery(spec, "c", form, "$1")}) AND ${kindFilter}
        ORDER BY score DESC, e.id, c.idx LIMIT $3`,
  };
  const legs: Record<string, readonly Hit[]> = {};
  const truncated: Record<string, boolean> = {};
  const lexicalMode: Record<string, "all" | "any"> = {};
  for (const [leg, statement] of Object.entries(statements)) {
    let form: "all" | "any" = pref === "any" ? "any" : "all";
    let rows = await sql.unsafe<HitRow>(statement(form), [query, kinds, take]);
    if (rows.length === 0 && pref === "all-then-any") {
      form = "any";
      rows = await sql.unsafe<HitRow>(statement(form), [query, kinds, take]);
    }
    legs[leg] = rows.slice(0, opts.limit).map(toHit);
    truncated[leg] = rows.length > opts.limit;
    lexicalMode[leg] = form;
  }
  let queryEmbedded: boolean | null = null;
  const [counts] = await sql.unsafe<{ chunks: number; embedded: number }>(
    `SELECT (SELECT count(*) FROM ${C} c JOIN ${E} e ON e.id = c.entity_id AND e.archived_at IS NULL)::int AS chunks,
            (SELECT count(*) FROM ${V} v JOIN ${C} c ON c.entity_id = v.entity_id AND c.idx = v.idx
                AND c.chunk_hash = v.embedded_hash
               JOIN ${E} e ON e.id = v.entity_id AND e.archived_at IS NULL
              WHERE v.model = $1)::int AS embedded`,
    [opts.embedder?.model ?? ""],
  );
  if (opts.embedder) {
    if (opts.embedder.dims !== spec.dims) {
      throw new Error(
        `search: embedder ${opts.embedder.model} has ${opts.embedder.dims} dims, the graph ${spec.dims}`,
      );
    }
    let vec: readonly number[] | undefined;
    try {
      [vec] = await opts.embedder.embed([query]);
      if (vec?.length !== spec.dims || !vec.every(Number.isFinite)) {
        throw new Error(`search: the query vector is not ${spec.dims} finite numbers`);
      }
    } catch (error) {
      vec = undefined;
      opts.onEmbedError?.(error);
    }
    queryEmbedded = vec !== undefined;
    if (vec) {
      const rows = await sql.unsafe<HitRow>(
        `SELECT e.id AS entity_id, e.kind, e.slug, e.name, (1 - (v.embedding <=> $1::halfvec))::float8 AS score,
                c.idx, c.text, c.char_start, c.char_end
           FROM ${V} v JOIN ${C} c ON c.entity_id = v.entity_id AND c.idx = v.idx
            AND c.chunk_hash = v.embedded_hash
           JOIN ${E} e ON e.id = v.entity_id
          WHERE v.model = $3 AND e.archived_at IS NULL AND ${kindFilter}
          ORDER BY v.embedding <=> $1::halfvec, e.id, c.idx LIMIT $4`,
        [`[${vec.join(",")}]`, kinds, opts.embedder.model, take],
      );
      legs.vector = rows.slice(0, opts.limit).map(toHit);
      truncated.vector = rows.length > opts.limit;
    }
  }
  return {
    legs,
    fused: fuse(legs, opts.limit),
    truncated,
    lexicalMode,
    coverage: { chunks: counts?.chunks ?? 0, embedded: counts?.embedded ?? 0, queryEmbedded },
  };
}

/**
 * Reciprocal rank fusion by entity. Each fused hit carries the passage that
 * ranked best in any leg (an entity matched by name in one leg and by text in
 * another keeps the text), or none when no leg found one.
 */
export function fuse(legs: Readonly<Record<string, readonly Hit[]>>, limit: number): Hit[] {
  const best = new Map<string, { rank: number; passage: Passage }>();
  for (const hits of Object.values(legs)) {
    hits.forEach((h, rank) => {
      const cur = best.get(h.entityId);
      if (h.passage && (!cur || rank < cur.rank))
        best.set(h.entityId, { rank, passage: h.passage });
    });
  }
  return reciprocalRankFusion(
    Object.values(legs).map((items) => ({ items: [...items] })),
    { key: (h: Hit) => h.entityId, limit },
  ).map((f) => {
    const passage = best.get(f.item.entityId)?.passage;
    const { passage: _drop, ...rest } = f.item;
    return passage ? { ...rest, score: f.score, passage } : { ...rest, score: f.score };
  });
}

export interface EntityView {
  readonly id: string;
  readonly kind: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly body: string | null;
  readonly attrs: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
}

export async function readEntity(
  sql: Sql,
  input: GraphSpec,
  key: EntityKey | { id: string },
): Promise<EntityView | null> {
  const spec = graphSpec(input);
  const E = table(spec, "entities");
  const [row] = await sql.unsafe<{
    id: string;
    kind: string;
    slug: string;
    name: string;
    description: string | null;
    body: string | null;
    attrs: string;
    updated_at: string;
  }>(
    `SELECT id, kind, slug, name, description, body, attrs::text AS attrs, ${iso("updated_at")} AS updated_at
       FROM ${E} WHERE archived_at IS NULL AND ${"id" in key ? "id = $1::uuid AND $2::text IS NULL" : "kind = $2 AND slug = $1"}`,
    "id" in key ? [key.id, null] : [key.slug, key.kind],
  );
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    slug: row.slug,
    name: row.name,
    description: row.description,
    body: row.body,
    attrs: parseJson(row.attrs),
    updatedAt: row.updated_at,
  };
}

export async function citationsFor(
  sql: Sql,
  input: GraphSpec,
  entityIds: readonly string[],
): Promise<Citation[]> {
  if (entityIds.length === 0) return [];
  const spec = graphSpec(input);
  const rows = await sql.unsafe<{
    entity_id: string;
    surface: string;
    native_id: string;
    url: string | null;
    snapshot_as_of: string | null;
    ingested_at: string;
  }>(
    `SELECT entity_id, surface, native_id, url, ${iso("snapshot_as_of")} AS snapshot_as_of, ${iso("ingested_at")} AS ingested_at
       FROM ${table(spec, "surface_refs")}
      WHERE archived_at IS NULL AND entity_id IN (SELECT (jsonb_array_elements_text($1::text::jsonb))::uuid)
      ORDER BY entity_id, surface, native_id`,
    [JSON.stringify([...new Set(entityIds)])],
  );
  return rows.map((r) => ({
    entityId: r.entity_id,
    surface: r.surface,
    nativeId: r.native_id,
    url: r.url,
    snapshotAsOf: r.snapshot_as_of,
    ingestedAt: r.ingested_at,
  }));
}

export interface NeighborhoodNode {
  readonly id: string;
  readonly kind: string;
  readonly slug: string;
  readonly name: string;
  readonly distance: number;
}

export interface NeighborhoodEdge {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly relType: string;
  readonly role: string | null;
}

export interface Neighborhood {
  readonly rootId: string;
  readonly nodes: readonly NeighborhoodNode[];
  readonly edges: readonly NeighborhoodEdge[];
  readonly truncated: boolean;
}

/** Active edges in either direction, breadth first to `depth` (1 or 2), at most `maxNodes` nodes. */
export async function neighborhood(
  sql: Sql,
  input: GraphSpec,
  rootId: string,
  opts: { readonly depth: 1 | 2; readonly maxNodes: number },
): Promise<Neighborhood> {
  const spec = graphSpec(input);
  const E = table(spec, "entities");
  const R = table(spec, "relationships");
  const seen = new Map<string, number>([[rootId, 0]]);
  const edges = new Map<string, NeighborhoodEdge>();
  let frontier = [rootId];
  let truncated = false;
  // Rows read per hop: enough to fill maxNodes several times over, never a hub's every edge.
  const edgeCap = opts.maxNodes * 4;
  for (let d = 1; d <= opts.depth && frontier.length > 0; d++) {
    const read = await sql.unsafe<{
      id: string;
      source_id: string;
      target_id: string;
      rel_type: string;
      role: string | null;
    }>(
      `SELECT r.id, r.source_id, r.target_id, r.rel_type, r.role FROM ${R} r
         JOIN ${E} s ON s.id = r.source_id AND s.archived_at IS NULL
         JOIN ${E} t ON t.id = r.target_id AND t.archived_at IS NULL
        WHERE r.archived_at IS NULL
          AND (r.source_id IN (SELECT (jsonb_array_elements_text($1::text::jsonb))::uuid)
            OR r.target_id IN (SELECT (jsonb_array_elements_text($1::text::jsonb))::uuid))
        ORDER BY r.created_at, r.id LIMIT $2`,
      [JSON.stringify(frontier), edgeCap + 1],
    );
    if (read.length > edgeCap) truncated = true;
    const rows = read.slice(0, edgeCap);
    const next: string[] = [];
    for (const r of rows) {
      for (const id of [r.source_id, r.target_id]) {
        if (seen.has(id)) continue;
        if (seen.size >= opts.maxNodes) {
          truncated = true;
          continue;
        }
        seen.set(id, d);
        next.push(id);
      }
      if (seen.has(r.source_id) && seen.has(r.target_id)) {
        edges.set(r.id, {
          id: r.id,
          sourceId: r.source_id,
          targetId: r.target_id,
          relType: r.rel_type,
          role: r.role,
        });
      }
    }
    frontier = next;
  }
  const nodes = await sql.unsafe<{ id: string; kind: string; slug: string; name: string }>(
    `SELECT id, kind, slug, name FROM ${E}
      WHERE archived_at IS NULL AND id IN (SELECT (jsonb_array_elements_text($1::text::jsonb))::uuid) ORDER BY id`,
    [JSON.stringify([...seen.keys()])],
  );
  return {
    rootId,
    nodes: nodes
      .map((n) => ({ ...n, distance: seen.get(n.id) ?? 0 }))
      .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id)),
    edges: [...edges.values()],
    truncated,
  };
}

export interface ContextPack {
  readonly entity: EntityView;
  readonly bodyTruncated: boolean;
  readonly neighborhood: Neighborhood;
  readonly citations: readonly Citation[];
}

/** One entity, its body up to `maxBodyChars`, its depth-1 neighborhood and its sources. */
export async function contextPack(
  sql: Sql,
  input: GraphSpec,
  key: EntityKey | { id: string },
  opts: { readonly maxBodyChars: number; readonly maxNodes: number },
): Promise<ContextPack | null> {
  const entity = await readEntity(sql, input, key);
  if (!entity) return null;
  const { body, cut } = truncateBody(entity.body, opts.maxBodyChars);
  const [hood, citations] = await Promise.all([
    neighborhood(sql, input, entity.id, { depth: 1, maxNodes: opts.maxNodes }),
    citationsFor(sql, input, [entity.id]),
  ]);
  return { entity: { ...entity, body }, bodyTruncated: cut, neighborhood: hood, citations };
}

export interface ResolveResult {
  readonly match: { readonly id: string; readonly slug: string } | null;
  readonly method: "slug" | "name" | "alias" | null;
  readonly candidates: readonly {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
  }[];
}

/**
 * Exact tiers only, in order: the slug, the name (case-folded), then
 * `attrs.aliases`. An ambiguous tier answers no match with its candidates;
 * nothing fuzzier ever matches (it is a proposal's job).
 */
export async function resolve(
  sql: Sql,
  input: GraphSpec,
  q: { readonly kind: string; readonly name: string; readonly slug?: string },
): Promise<ResolveResult> {
  const spec = graphSpec(input);
  const E = table(spec, "entities");
  const tiers: [ResolveResult["method"], string, string][] = [
    ["slug", "slug = $2", q.slug ?? ""],
    ["name", "lower(name) = lower($2)", q.name],
    ["alias", "attrs->'aliases' ? $2", q.name],
  ];
  for (const [method, where, value] of tiers) {
    if (value === "") continue;
    const rows = await sql.unsafe<{ id: string; slug: string; name: string }>(
      `SELECT id, slug, name FROM ${E} WHERE archived_at IS NULL AND kind = $1 AND ${where} ORDER BY slug LIMIT 6`,
      [q.kind, value],
    );
    if (rows.length === 1) {
      const [only] = rows as [{ id: string; slug: string; name: string }];
      return { match: { id: only.id, slug: only.slug }, method, candidates: [] };
    }
    if (rows.length > 1) return { match: null, method: null, candidates: rows };
  }
  return { match: null, method: null, candidates: [] };
}

export interface HistoryEntry {
  readonly action: string;
  readonly actor: string;
  readonly summary: string | null;
  readonly at: string;
}

/** An entity's audit trail, newest first. */
export async function history(
  sql: Sql,
  input: GraphSpec,
  entityId: string,
  limit: number,
): Promise<HistoryEntry[]> {
  const spec = graphSpec(input);
  const rows = await sql.unsafe<{
    action: string;
    actor: string;
    diff_summary: string | null;
    at: string;
  }>(
    `SELECT action, actor, diff_summary, ${iso("created_at")} AS at FROM ${table(spec, "audit")}
      WHERE entity_id = $1::uuid ORDER BY created_at DESC, id LIMIT $2`,
    [entityId, limit],
  );
  return rows.map((r) => ({ action: r.action, actor: r.actor, summary: r.diff_summary, at: r.at }));
}
