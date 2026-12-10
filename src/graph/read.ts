/**
 * The default reads (target §6): search, read, neighborhood, context pack,
 * resolve and history, over the target schema. Archived rows are never
 * served. Every function takes the autocommit `Sql` and runs read-only.
 */
import type { Sql } from "../db/index.ts";
import {
  allThenAny,
  type Fragment,
  type LegStrategy,
  type LexicalForm,
  lexicalRanked,
  reciprocalRankFusion,
  runLegs,
  sql,
  trusted,
  tsquery,
  vectorRanked,
} from "../retrieval/index.ts";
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

function documents(spec: GraphSpec, alias: string, form: LexicalForm, query: string) {
  return spec.languages.map((l) => ({
    match: sql`${trusted(`${alias}.tsv_${l.code}`)}`,
    query: tsquery(query, form, { config: l.config }),
  }));
}

/**
 * `body` cut to `max` characters (code points, as Postgres `left()` counts
 * them, so an astral character is never split), and whether it was cut.
 */
export function truncateBody(
  body: string | null,
  max: number,
): { body: string | null; cut: boolean } {
  // Fewer UTF-16 units than `max` means fewer code points too: skip the split.
  if (body === null || body.length <= max) return { body, cut: false };
  const points = Array.from(body);
  return points.length > max
    ? { body: points.slice(0, max).join(""), cut: true }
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

/** What every built-in graph leg reads: the graph, the query and the kind filter. */
export interface GraphLegInput {
  readonly db: Sql;
  readonly spec: GraphSpec;
  readonly query: string;
  readonly kinds?: readonly string[];
}

function kindFilterOf(kinds: readonly string[] | undefined) {
  const k = JSON.stringify(kinds ?? []);
  return sql`(jsonb_array_length(${k}::text::jsonb) = 0 OR e.kind IN (SELECT jsonb_array_elements_text(${k}::text::jsonb)))`;
}

/** A lexical leg's side: the form that ran (`any` is the weaker signal). */
export interface LexicalSide {
  readonly mode: LexicalForm;
}

function lexicalLeg(
  input: GraphLegInput,
  lexical: SearchOptions["lexical"],
  statement: (form: LexicalForm, take: number) => Fragment,
): LegStrategy<object, Hit, LexicalSide> {
  return {
    run: async (_ctx, take) => {
      const run = await allThenAny(
        (form) => {
          const f = statement(form, take);
          return input.db.unsafe<HitRow>(f.text, f.params);
        },
        { prefer: lexical },
      );
      return { rows: run.items.map(toHit), side: { mode: run.mode } };
    },
  };
}

/** Built-in leg: entities whose name and description match the query (target tables). */
export function entityLexicalLeg(
  input: GraphLegInput,
  lexical?: SearchOptions["lexical"],
): LegStrategy<object, Hit, LexicalSide> {
  const spec = graphSpec(input.spec);
  const E = table(spec, "entities");
  return lexicalLeg(input, lexical, (form, take) =>
    lexicalRanked({
      select: sql`e.id AS entity_id, e.kind, e.slug, e.name`,
      from: sql`${trusted(E)} e`,
      documents: documents(spec, "e", form, input.query),
      where: sql`e.archived_at IS NULL AND ${kindFilterOf(input.kinds)}`,
      rankAs: "score",
      tiebreak: sql`e.id`,
      limit: take,
    }),
  );
}

/** Built-in leg: chunks whose text matches the query, each hit with its passage (target tables). */
export function passageLexicalLeg(
  input: GraphLegInput,
  lexical?: SearchOptions["lexical"],
): LegStrategy<object, Hit, LexicalSide> {
  const spec = graphSpec(input.spec);
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  return lexicalLeg(input, lexical, (form, take) =>
    lexicalRanked({
      select: sql`e.id AS entity_id, e.kind, e.slug, e.name, c.idx, c.text, c.char_start, c.char_end`,
      from: sql`${trusted(C)} c JOIN ${trusted(E)} e ON e.id = c.entity_id`,
      documents: documents(spec, "c", form, input.query),
      where: sql`e.archived_at IS NULL AND ${kindFilterOf(input.kinds)}`,
      rankAs: "score",
      tiebreak: sql`e.id, c.idx`,
      limit: take,
    }),
  );
}

/** A vector leg's side: false when the query could not be embedded (the list is then empty). */
export interface VectorSide {
  readonly queryEmbedded: boolean;
}

/**
 * Built-in leg: chunks nearest the query's vector (target tables). Does not
 * run (null) without an embedder; an embedder with the wrong width throws.
 * A failed embed is reported to `onEmbedError` and answers an empty list
 * with `queryEmbedded: false`, so the lexical legs still answer.
 */
export function vectorLeg(
  input: GraphLegInput,
  embedder: Embedder | null,
  onEmbedError?: (error: unknown) => void,
): LegStrategy<object, Hit, VectorSide> {
  const spec = graphSpec(input.spec);
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  const V = table(spec, "chunk_embeddings");
  return {
    run: async (_ctx, take) => {
      if (!embedder) return null;
      if (embedder.dims !== spec.dims) {
        throw new Error(
          `search: embedder ${embedder.model} has ${embedder.dims} dims, the graph ${spec.dims}`,
        );
      }
      let vec: readonly number[] | undefined;
      try {
        [vec] = await embedder.embed([input.query]);
        if (vec?.length !== spec.dims || !vec.every(Number.isFinite)) {
          throw new Error(`search: the query vector is not ${spec.dims} finite numbers`);
        }
      } catch (error) {
        onEmbedError?.(error);
        return { rows: [], side: { queryEmbedded: false } };
      }
      const f = vectorRanked({
        select: sql`e.id AS entity_id, e.kind, e.slug, e.name, c.idx, c.text, c.char_start, c.char_end`,
        from: sql`${trusted(V)} v JOIN ${trusted(C)} c ON c.entity_id = v.entity_id AND c.idx = v.idx
            AND c.chunk_hash = v.embedded_hash
           JOIN ${trusted(E)} e ON e.id = v.entity_id`,
        column: sql`v.embedding`,
        vector: vec,
        cast: "halfvec",
        where: sql`v.model = ${embedder.model} AND e.archived_at IS NULL AND ${kindFilterOf(input.kinds)}`,
        score: "similarity",
        scoreAs: "score",
        tiebreak: sql`e.id, c.idx`,
        limit: take,
      });
      const rows = await input.db.unsafe<HitRow>(f.text, f.params);
      return { rows: rows.map(toHit), side: { queryEmbedded: true } };
    },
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
  const leg: GraphLegInput = { db, spec, query, ...(opts.kinds ? { kinds: opts.kinds } : {}) };
  let counts = { chunks: 0, embedded: 0 };
  const legs = await runLegs(
    {},
    {
      entities: entityLexicalLeg(leg, opts.lexical),
      passages: passageLexicalLeg(leg, opts.lexical),
      coverage: {
        step: async () => {
          counts = await corpusCoverage(db, spec, opts.embedder?.model ?? "");
        },
      },
      vector: vectorLeg(leg, opts.embedder, opts.onEmbedError),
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
    truncated.vector = vector.truncated;
  }
  return {
    legs: lists,
    fused: fuse(lists, opts.limit),
    truncated,
    lexicalMode,
    coverage: { ...counts, queryEmbedded: vector ? vector.side.queryEmbedded : null },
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
