/**
 * The default reads (target §6): search, read, neighborhood, context pack,
 * resolve and history, over the target schema. Archived rows are never
 * served. Every function takes the autocommit `Sql` and runs read-only.
 */
import type { Sql } from "../db/index.ts";
import {
  type Fragment,
  type LexicalForm,
  reciprocalRankFusion,
  runLegs,
} from "../retrieval/index.ts";
import type { Anchor } from "./chunkers.ts";
import type { Embedder } from "./chunks.ts";
import {
  entityLexicalLeg,
  type GraphLegInput,
  passageLexicalLeg,
  type VectorLegOptions,
  vectorLeg,
} from "./legs.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";
import { iso, parseJson } from "./sql.ts";
import type { EntityKey } from "./write.ts";

export interface Passage {
  readonly idx: number;
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
  /** Where the passage sits in its source (spec `chunks.anchors`), when its segments say. */
  readonly anchor?: Anchor;
  /** A link to that place in the source, when the tool pack has `anchorLink`. */
  readonly link?: string;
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
  /** When the source itself says it was written or changed (ISO 8601); only where the app supplies it. */
  readonly sourceDate?: string | null;
  /** Who wrote or owns the record, as the source names them (the source's own text); only where the app supplies it. */
  readonly sourceAuthor?: string | null;
}

export interface SearchOptions {
  readonly limit: number;
  readonly kinds?: readonly string[];
  /** One more predicate over the entity row (alias `e`), applied in every leg. */
  readonly filter?: Fragment;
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
  /**
   * How many nearest vectors the vector leg takes before its filters
   * (`VectorLegOptions.candidates`), given `limit` + 1, the kinds and whether
   * there is a `filter`. Raise it when `truncated.vector` is true on a list
   * shorter than `limit`; on an HNSW index raise `hnsw.ef_search` (40 by
   * default) with it, or nothing changes.
   */
  readonly candidates?: VectorLegOptions["candidates"];
}

export interface SearchResult {
  /** One ranked list per leg, never merged into one score. */
  readonly legs: Readonly<Record<string, readonly Hit[]>>;
  /** Reciprocal rank fusion over the legs, by entity. */
  readonly fused: readonly Hit[];
  /**
   * Whether a cap cut each list. `vector` is also true when the list is short
   * because its nearest vectors ran out before the filters (`VectorSide.incomplete`).
   */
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

/** Chunks and embedded chunks of live entities: the corpus-wide coverage a search reports. */
async function corpusCoverage(db: Sql, spec: GraphSpec, model: string) {
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  const V = table(spec, "chunk_embeddings");
  const [counts] = await db.unsafe<{ chunks: number; embedded: number }>(
    `SELECT (SELECT count(*) FROM ${C} c JOIN ${E} e ON e.id = c.entity_id AND e.archived_at IS NULL)::int AS chunks,
            (SELECT count(*) FROM ${V} v JOIN ${C} c ON c.entity_id = v.entity_id AND c.idx = v.idx
                AND c.chunk_hash = v.embedded_hash
               JOIN ${E} e ON e.id = v.entity_id AND e.archived_at IS NULL
              WHERE v.model = $1)::int AS embedded`,
    [model],
  );
  return { chunks: counts?.chunks ?? 0, embedded: counts?.embedded ?? 0 };
}

/** `search`'s run ctx: the legs' input plus the slot its coverage step fills. */
interface SearchCtx extends GraphLegInput {
  coverage: { chunks: number; embedded: number };
}

/**
 * The default search over the target tables: the built-in legs run in
 * order (entities, passages, the coverage count, vector) and their lists
 * come back side by side, plus a fused list.
 */
export async function search(
  db: Sql,
  input: GraphSpec,
  query: string,
  opts: SearchOptions,
): Promise<SearchResult> {
  const spec = graphSpec(input);
  // The coverage step writes into this run's ctx, never a closure shared across calls.
  const ctx: SearchCtx = {
    db,
    query,
    ...(opts.kinds ? { kinds: opts.kinds } : {}),
    ...(opts.filter ? { filter: opts.filter } : {}),
    coverage: { chunks: 0, embedded: 0 },
  };
  const legs = await runLegs(
    ctx,
    {
      entities: entityLexicalLeg(spec, opts.lexical),
      passages: passageLexicalLeg(spec, opts.lexical),
      coverage: {
        step: async (c: SearchCtx) => {
          c.coverage = await corpusCoverage(c.db, spec, opts.embedder?.model ?? "");
        },
      },
      vector: vectorLeg(
        spec,
        opts.embedder,
        opts.onEmbedError,
        opts.candidates ? { candidates: opts.candidates } : {},
      ),
    },
    { limit: opts.limit },
  );
  const lists: Record<string, readonly Hit[]> = {};
  const truncated: Record<string, boolean> = {};
  const lexicalMode: Record<string, LexicalForm> = {};
  for (const name of ["entities", "passages"] as const) {
    const a = legs[name];
    if (!a) continue;
    lists[name] = a.items;
    truncated[name] = a.truncated;
    lexicalMode[name] = a.side.mode;
  }
  // A failed embed leaves the vector list out, as an absent embedder does.
  const vector = legs.vector;
  if (vector?.side.queryEmbedded) {
    lists.vector = vector.items;
    truncated.vector = vector.truncated || vector.side.incomplete === true;
  }
  return {
    legs: lists,
    fused: fuse(lists, opts.limit),
    truncated,
    lexicalMode,
    coverage: { ...ctx.coverage, queryEmbedded: vector ? vector.side.queryEmbedded : null },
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

export interface ReadEntityOptions {
  /**
   * Read only this window of the body (characters as Postgres counts them,
   * from 0), and the body's whole length as `bodyLength`. Default: the whole body.
   */
  readonly bodyWindow?: { readonly offset: number; readonly maxChars: number };
}

export async function readEntity(
  sql: Sql,
  input: GraphSpec,
  key: EntityKey | { id: string },
  opts: ReadEntityOptions = {},
): Promise<(EntityView & { readonly bodyLength?: number }) | null> {
  const spec = graphSpec(input);
  const E = table(spec, "entities");
  const w = opts.bodyWindow;
  if (
    w &&
    !(
      Number.isInteger(w.offset) &&
      w.offset >= 0 &&
      Number.isInteger(w.maxChars) &&
      w.maxChars >= 1
    )
  )
    throw new Error(`readEntity: bad bodyWindow ${JSON.stringify(w)}`);
  // The window is two integers checked above, spliced as numbers.
  const body = w
    ? `substr(body, ${w.offset + 1}, ${w.maxChars}) AS body, length(body)::int AS body_length`
    : "body, NULL::int AS body_length";
  const [row] = await sql.unsafe<{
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
    `SELECT id, kind, slug, name, description, ${body}, attrs::text AS attrs, ${iso("updated_at")} AS updated_at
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
    ...(w ? { bodyLength: Number(row.body_length ?? 0) } : {}),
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

export interface ResolveResult {
  readonly match: { readonly id: string; readonly slug: string } | null;
  readonly method: "slug" | "name" | "alias" | null;
  readonly candidates: readonly {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
  }[];
}

/** Most candidates an ambiguous resolve lists; it reads one more row to say the list was cut. */
export const RESOLVE_CANDIDATES = 5;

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
      `SELECT id, slug, name FROM ${E} WHERE archived_at IS NULL AND kind = $1 AND ${where} ORDER BY slug LIMIT ${RESOLVE_CANDIDATES + 1}`,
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
