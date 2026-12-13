/**
 * The built-in search legs over the target tables (target §6): entities and
 * passages by lexical match, passages by vector. `search` runs them in its
 * default order; an app may run them in its own pipeline beside legs of its own.
 */
import type { Sql } from "../db/index.ts";
import {
  allThenAny,
  entityPoolLeg,
  type Fragment,
  join,
  type LegStrategy,
  type LexicalForm,
  lexicalRanked,
  type Pooled,
  type PoolLimits,
  type PoolLink,
  type PoolSide,
  pooledLinks,
  sql,
  trusted,
  tsquery,
  vectorRanked,
} from "../retrieval/index.ts";
import type { Embedder } from "./chunks.ts";
import type { Hit, SearchOptions } from "./read.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";

/** Each language's stored tsvector on `alias` with the query in `form`. */
export function documents(spec: GraphSpec, alias: string, form: LexicalForm, query: string) {
  return spec.languages.map((l) => ({
    match: sql`${trusted(`${alias}.tsv_${l.code}`)}`,
    query: tsquery(query, form, { config: l.config }),
  }));
}

/**
 * A passage hit's columns: the chunk's position and text, and its anchor
 * when the spec stores anchors. Without them the text is the v0 select's.
 */
export function passageColumns(spec: GraphSpec): string {
  const base = "e.id AS entity_id, e.kind, e.slug, e.name, c.idx, c.text, c.char_start, c.char_end";
  return spec.chunks?.anchors ? `${base}, c.anchor_start, c.anchor_end` : base;
}

export type HitRow = {
  entity_id: string;
  kind: string;
  slug: string;
  name: string;
  score: number;
  idx?: number | null;
  text?: string | null;
  char_start?: number | null;
  char_end?: number | null;
  anchor_start?: number | null;
  anchor_end?: number | null;
};

/** A vector hit beside the counts every row repeats; null hit columns when nothing matched. */
type VectorRow = (HitRow | { entity_id: null }) & {
  returned?: number;
  more?: boolean;
};

export function toHit(r: HitRow): Hit {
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
            ...(r.anchor_start == null
              ? {}
              : { anchor: { start: Number(r.anchor_start), end: Number(r.anchor_end) } }),
          },
        }),
  };
}

/**
 * The per-query context every built-in graph leg reads from the run's ctx:
 * the database, the query and the kind filter. What stays fixed for the life
 * of a pipeline (the graph spec, the lexical preference, the embedder) is
 * given to the leg builders instead, so a pipeline built once runs any query.
 */
export interface GraphLegInput {
  readonly db: Sql;
  readonly query: string;
  readonly kinds?: readonly string[];
  /**
   * One more predicate over the entity row (alias `e`), ANDed into every leg.
   * The vector leg applies it as it does `kinds`, after its nearest cut, so a
   * narrow filter can leave the list short (`VectorSide.incomplete`).
   */
  readonly filter?: Fragment;
}

function kindFilterOf(kinds: readonly string[] | undefined) {
  const k = JSON.stringify(kinds ?? []);
  return sql`(jsonb_array_length(${k}::text::jsonb) = 0 OR e.kind IN (SELECT jsonb_array_elements_text(${k}::text::jsonb)))`;
}

/** A live entity (alias `e`) that passes the run's kinds and filter. */
export function liveEntity(ctx: Pick<GraphLegInput, "kinds" | "filter">): Fragment {
  const live = sql`e.archived_at IS NULL AND ${kindFilterOf(ctx.kinds)}`;
  return ctx.filter ? sql`${live} AND (${ctx.filter})` : live;
}

/** A lexical leg's side: the form that ran (`any` is the weaker signal). */
export interface LexicalSide {
  readonly mode: LexicalForm;
}

function lexicalLeg(
  lexical: SearchOptions["lexical"],
  statement: (ctx: GraphLegInput, form: LexicalForm, take: number) => Fragment,
): LegStrategy<GraphLegInput, Hit, LexicalSide> {
  return {
    run: async (ctx, take) => {
      const run = await allThenAny(
        (form) => {
          const f = statement(ctx, form, take);
          return ctx.db.unsafe<HitRow>(f.text, f.params);
        },
        { prefer: lexical },
      );
      return { rows: run.items.map(toHit), side: { mode: run.mode } };
    },
  };
}

/** Built-in leg: entities whose name and description match the query (target tables). */
export function entityLexicalLeg(
  input: GraphSpec,
  lexical?: SearchOptions["lexical"],
): LegStrategy<GraphLegInput, Hit, LexicalSide> {
  const spec = graphSpec(input);
  const E = table(spec, "entities");
  return lexicalLeg(lexical, (ctx, form, take) =>
    lexicalRanked({
      select: sql`e.id AS entity_id, e.kind, e.slug, e.name`,
      from: sql`${trusted(E)} e`,
      documents: documents(spec, "e", form, ctx.query),
      where: liveEntity(ctx),
      rankAs: "score",
      tiebreak: sql`e.id`,
      limit: take,
    }),
  );
}

/** Built-in leg: chunks whose text matches the query, each hit with its passage (target tables). */
export function passageLexicalLeg(
  input: GraphSpec,
  lexical?: SearchOptions["lexical"],
): LegStrategy<GraphLegInput, Hit, LexicalSide> {
  const spec = graphSpec(input);
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  return lexicalLeg(lexical, (ctx, form, take) =>
    lexicalRanked({
      select: sql`${trusted(passageColumns(spec))}`,
      from: sql`${trusted(C)} c JOIN ${trusted(E)} e ON e.id = c.entity_id`,
      documents: documents(spec, "c", form, ctx.query),
      where: liveEntity(ctx),
      rankAs: "score",
      tiebreak: sql`e.id, c.idx`,
      limit: take,
    }),
  );
}

/**
 * A vector leg's side: `queryEmbedded` is false when the query could not be
 * embedded (the list is then empty), and `embedError` then holds what the
 * embed threw, so a pipeline without `onEmbedError` still sees it.
 */
export interface VectorSide {
  readonly queryEmbedded: boolean;
  readonly embedError?: unknown;
  /**
   * True when the list is short and the table holds more of the model's
   * vectors than the leg looked at, so matches may be missing: the cut
   * (`candidates`) or the index scan (`hnsw.ef_search`, dead entries, another
   * model's vectors, an iterative scan's budget) ran out before the filters.
   * `returned` below `asked` points at the scan, equal to it at `candidates`.
   * All three are absent when the query was not embedded.
   */
  readonly incomplete?: boolean;
  /** Nearest vectors asked for before the filters: what `candidates` answered. */
  readonly asked?: number;
  /** Nearest vectors the scan gave. */
  readonly returned?: number;
}

export interface VectorLegOptions {
  /**
   * How many nearest vectors to take before the chunk, archive, kind
   * and `filter` tests, given the rows wanted: an integer of at least `take`. Default
   * `take * 4`. Those filters run after the cut, so a narrow kind filter or
   * many archived or stale rows can leave the list short, with or without an
   * index; the side's `incomplete` says when. On an HNSW index the scan
   * returns at most `hnsw.ef_search` rows (40 unless raised, 1,000 at most),
   * and the model filter runs on those: set it at least this high for the
   * leg's role or database, turn on pgvector's iterative scan to go past it,
   * and give a table that holds two models an index per model. `kinds` is the
   * run's kind filter and `filtered` says it has a `filter`, so only those
   * searches need to pay for a larger cut.
   */
  readonly candidates?: (take: number, kinds?: readonly string[], filtered?: boolean) => number;
}

/**
 * Built-in leg: chunks nearest the query's vector (target tables). It takes
 * the nearest `candidates(take)` vectors of the embedder's model from the
 * embeddings table alone (so an HNSW index on the halfvec column can serve
 * it), then keeps those whose chunk is current and whose entity is live and
 * of the run's kinds and passes its filter, nearest first. Does not run (null) without an embedder. An embedder whose width is not the graph's
 * throws when the leg runs (after any earlier stages, before the embed call),
 * not when it is built. A failed embed is reported to `onEmbedError` and answers an empty list
 * with `queryEmbedded: false` and the error as `embedError`, so the lexical legs still answer.
 */
export function vectorLeg(
  input: GraphSpec,
  embedder: Embedder | null,
  onEmbedError?: (error: unknown) => void,
  options?: VectorLegOptions,
): LegStrategy<GraphLegInput, Hit, VectorSide> {
  const spec = graphSpec(input);
  const candidates = options?.candidates ?? ((take: number) => take * 4);
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  const V = table(spec, "chunk_embeddings");
  return {
    run: async (ctx, take) => {
      if (!embedder) return null;
      if (embedder.dims !== spec.dims) {
        throw new Error(
          `search: embedder ${embedder.model} has ${embedder.dims} dims, the graph ${spec.dims}`,
        );
      }
      // Before the embed call, which costs money.
      const want = candidates(take, ctx.kinds, ctx.filter !== undefined);
      if (!Number.isInteger(want) || want < take) {
        throw new RangeError(
          `vectorLeg: candidates(${take}) must be an integer of at least ${take}, got ${want}`,
        );
      }
      let vec: readonly number[] | undefined;
      try {
        [vec] = await embedder.embed([ctx.query]);
        if (vec?.length !== spec.dims || !vec.every(Number.isFinite)) {
          throw new Error(`search: the query vector is not ${spec.dims} finite numbers`);
        }
      } catch (error) {
        onEmbedError?.(error);
        return { rows: [], side: { queryEmbedded: false, embedError: error } };
      }
      // Nearest first, on the embeddings table alone, so the planner can
      // walk the vector index and stop at the limit; chunks and entities are
      // joined after the cut. Joining them first hides the index: the planner
      // then scores every vector and sorts.
      const nearest = vectorRanked({
        select: sql`v.entity_id, v.idx, v.embedded_hash`,
        from: sql`${trusted(V)} v`,
        column: sql`v.embedding`,
        vector: vec,
        cast: "halfvec",
        where: sql`v.model = ${embedder.model}`,
        score: "distance",
        scoreAs: "distance",
        limit: want,
      });
      // One row always comes back, so a list with no hits still says how many
      // vectors it looked at. `more` is asked of the table, only for a short
      // list: no setting says what an index scan skipped.
      // Ordered by distance, not by score: a zero vector's NaN stays last.
      const f = sql`WITH n AS MATERIALIZED (${nearest}), hits AS (
  SELECT ${trusted(passageColumns(spec))},
         n.distance, (1 - n.distance)::float8 AS score
    FROM n
    JOIN ${trusted(C)} c ON c.entity_id = n.entity_id AND c.idx = n.idx AND c.chunk_hash = n.embedded_hash
    JOIN ${trusted(E)} e ON e.id = n.entity_id
   WHERE ${liveEntity(ctx)}
   ORDER BY n.distance, e.id, c.idx
   LIMIT ${take}
)
SELECT h.*, l.returned,
       CASE WHEN l.kept < ${take} THEN l.returned < (SELECT count(*) FROM (
         SELECT 1 FROM ${trusted(V)} v WHERE v.model = ${embedder.model} LIMIT ${want + 1}) held)
            ELSE false END AS more
  FROM (SELECT (SELECT count(*) FROM n)::int AS returned, (SELECT count(*) FROM hits) AS kept) l
  LEFT JOIN hits h ON true
 ORDER BY h.distance, h.entity_id, h.idx`;
      const answer = await ctx.db.unsafe<VectorRow>(f.text, f.params);
      const rows = answer.filter((r): r is VectorRow & HitRow => r.entity_id !== null);
      const { returned = 0, more = false } = answer[0] ?? {};
      const side = { queryEmbedded: true, incomplete: more, asked: want, returned };
      return { rows: rows.map(toHit), side };
    },
  };
}

/** Edges that link a page to its documents: the type, and which end is the page. */
export interface GraphPoolLink {
  readonly relType: string;
  readonly pageIs: "source" | "target";
}

export interface GraphPoolLegOptions {
  /** The kinds that act as pages (`person`, `project`). Entities of these kinds are never rows. */
  readonly pageKinds: readonly string[];
  readonly links: readonly GraphPoolLink[];
  /**
   * The lexical form for both matches: the pages' names and the pooled
   * passages. By default, when no page holds every word of the query, a page
   * that holds any one of them is opened; `all` turns that off for both.
   */
  readonly lexical?: SearchOptions["lexical"];
  readonly limits?: PoolLimits;
}

const idsIn = (ids: readonly string[]) =>
  sql`(SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb))`;

/** Every chunk of the pool may be ranked before the best one per document is kept. */
const ALL_CHUNKS = 2_147_483_647;

/**
 * Built-in leg, opt-in: the documents linked to the entities the query names
 * (target tables). Pages are entities of `pageKinds` matched by name and
 * description; their active edges of the given types pool the live entities
 * at the other end, newest edge first; the pool is ranked by its best passage
 * for the query, and linked documents that do not match follow without a
 * passage and with score 0. The run's `kinds` and `filter` apply to the
 * documents, never the pages. Kinds and edge types are checked when the leg is built.
 */
export function graphPoolLeg(
  input: GraphSpec,
  o: GraphPoolLegOptions,
): LegStrategy<GraphLegInput, Pooled<Hit>, PoolSide> {
  const spec = graphSpec(input);
  const { pageKinds, links } = o;
  if (pageKinds.length === 0) throw new Error("graphPoolLeg: at least one page kind");
  if (links.length === 0) throw new Error("graphPoolLeg: at least one link");
  for (const k of pageKinds)
    if (!spec.vocabulary.kinds.includes(k)) throw new Error(`graphPoolLeg: unknown kind "${k}"`);
  for (const l of links)
    if (!spec.vocabulary.edges.includes(l.relType))
      throw new Error(`graphPoolLeg: unknown edge type "${l.relType}"`);

  const E = trusted(table(spec, "entities"));
  const C = trusted(table(spec, "chunks"));
  const R = trusted(table(spec, "relationships"));
  const matchPages = entityLexicalLeg(spec, o.lexical);
  const pageKindList = JSON.stringify(pageKinds);
  const liveDocument = (ctx: GraphLegInput) =>
    sql`${liveEntity(ctx)}
      AND e.kind NOT IN (SELECT jsonb_array_elements_text(${pageKindList}::text::jsonb))`;
  const ends = {
    source: { page: trusted("source_id"), doc: trusted("target_id") },
    target: { page: trusted("target_id"), doc: trusted("source_id") },
  };
  // One row per page and document, so two edges between a pair spend one place under the cap.
  const pairs = (pageIds: readonly string[]) =>
    sql`(SELECT page_id, doc_id, max(created_at) AS linked_at FROM (${join(
      links.map(
        (
          l,
        ) => sql`SELECT ${ends[l.pageIs].page} AS page_id, ${ends[l.pageIs].doc} AS doc_id, created_at
             FROM ${R}
            WHERE archived_at IS NULL AND rel_type = ${l.relType}
              AND ${ends[l.pageIs].page} IN ${idsIn(pageIds)}`,
      ),
      " UNION ALL ",
    )}) r GROUP BY page_id, doc_id) l JOIN ${E} e ON e.id = l.doc_id`;

  return entityPoolLeg<GraphLegInput, Hit>({
    pages: async (ctx, take) => {
      const found = await matchPages.run({ db: ctx.db, query: ctx.query, kinds: pageKinds }, take);
      return (found?.rows ?? []).map((h) => h.entityId);
    },
    links: async (ctx, pageIds, perPage) => {
      const f = pooledLinks({
        links: [
          {
            table: pairs(pageIds),
            pageColumn: sql`l.page_id`,
            docColumn: sql`l.doc_id`,
            where: liveDocument(ctx),
            orderBy: sql`l.linked_at DESC, l.doc_id`,
          },
        ],
        pageIds,
        perPage,
        keyType: "uuid",
      });
      return ctx.db.unsafe<PoolLink>(f.text, f.params);
    },
    score: async (ctx, docIds, take) => {
      const run = await allThenAny(
        (form) => {
          const ranked = lexicalRanked({
            select: sql`${trusted(passageColumns(spec))}`,
            from: sql`${C} c JOIN ${E} e ON e.id = c.entity_id`,
            documents: documents(spec, "c", form, ctx.query),
            where: sql`e.archived_at IS NULL AND e.id IN ${idsIn(docIds)}`,
            rankAs: "score",
            limit: ALL_CHUNKS,
          });
          const f = sql`SELECT * FROM (
  SELECT DISTINCT ON (entity_id) * FROM (${ranked}) c ORDER BY entity_id, score DESC, idx
) best ORDER BY score DESC, entity_id LIMIT ${take}`;
          return ctx.db.unsafe<HitRow>(f.text, f.params);
        },
        { prefer: o.lexical },
      );
      return run.items.map(toHit);
    },
    // ponytail: fusion ranks these like any hit, make them optional if an eval shows one displacing a core hit in the fused top 3
    unmatched: async (ctx, docIds) => {
      const f = sql`SELECT e.id AS entity_id, e.kind, e.slug, e.name, 0 AS score
  FROM ${E} e WHERE e.archived_at IS NULL AND e.id IN ${idsIn(docIds)}`;
      return (await ctx.db.unsafe<HitRow>(f.text, f.params)).map(toHit);
    },
    docId: (hit) => hit.entityId,
    ...(o.limits ? { limits: o.limits } : {}),
  });
}
