/**
 * The entity pooling leg (target §6): pages (an app's entity pages, hubs,
 * topics) are matched to the query, the documents linked to the best pages
 * are pooled, and the pool is ranked against the query. Rows are documents
 * only: a page leads to documents and never takes a slot of its own.
 *
 * Opt-in: nothing runs it by default. {@link entityPoolLeg} knows no table;
 * every read is injected. {@link pooledLinks} builds the link read over an
 * app's own link tables.
 */
import { checkKeyType } from "./documents.ts";
import { type Fragment, join, sql, type Trusted, trusted } from "./fragment.ts";
import type { LegStrategy } from "./run-legs.ts";

export interface PoolLimits {
  /** Pages the query may open. Default 3. */
  readonly pages?: number;
  /** Documents one page may add. Default 30. */
  readonly perPage?: number;
  /**
   * Documents in the pool, all pages together. Default 60. Pages fill it in
   * rank order, so at the defaults two full pages leave the third no room.
   */
  readonly pool?: number;
}

export interface PoolLink {
  readonly pageId: string;
  readonly docId: string;
}

/** What the leg reports beside its rows. */
export interface PoolSide {
  /** Pages the query matched. */
  readonly pages: number;
  /** Documents pooled from them; equal to `limits.pool` when that cap may have cut the pool. */
  readonly pooled: number;
  /** Pooled documents `score` returned: never more than the leg was asked for. */
  readonly matched: number;
}

/** A document with every opened page that linked it, best page first. */
export type Pooled<Doc> = Doc & { readonly pooledFrom: readonly string[] };

/**
 * The leg's reads, run one after another. Each is handed the run's abort
 * `signal` last, for its own statement; an aborted run starts no further read.
 */
export interface EntityPoolLegInput<Ctx, Doc> {
  /** Page ids that match the query, best first. Asked for `limits.pages`. */
  pages(ctx: Ctx, take: number, signal?: AbortSignal): Promise<readonly string[]>;
  /**
   * The documents those pages link, at most `perPage` per page, each page's
   * in the order its unmatched documents should be kept (newest first, say).
   */
  links(
    ctx: Ctx,
    pageIds: readonly string[],
    perPage: number,
    signal?: AbortSignal,
  ): Promise<readonly PoolLink[]>;
  /**
   * The pooled documents that match the query, ranked, one row per document
   * (its best passage). Documents that do not match are absent.
   */
  score(
    ctx: Ctx,
    docIds: readonly string[],
    take: number,
    signal?: AbortSignal,
  ): Promise<readonly Doc[]>;
  /** Rows for the pooled documents `score` did not return. Without it they are dropped. */
  unmatched?(ctx: Ctx, docIds: readonly string[], signal?: AbortSignal): Promise<readonly Doc[]>;
  docId(doc: Doc): string;
  readonly limits?: PoolLimits;
}

function positive(where: string, name: string, n: number): number {
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`rootstock ${where}: ${name} must be a positive integer, got ${n}`);
  return n;
}

/**
 * The pooled documents, each with the pages that linked it: pages in rank
 * order, each page's links in the order given, a document pooled once.
 */
function poolOf(
  pageIds: readonly string[],
  links: readonly PoolLink[],
  perPage: number,
  max: number,
): Map<string, string[]> {
  const byPage = new Map(pageIds.map((id) => [id, new Set<string>()]));
  for (const { pageId, docId } of links) {
    const docs = byPage.get(pageId);
    if (docs && docs.size < perPage) docs.add(docId);
  }
  const pool = new Map<string, string[]>();
  for (const [pageId, docs] of byPage) {
    for (const docId of docs) {
      const from = pool.get(docId);
      if (from) from.push(pageId);
      else if (pool.size < max) pool.set(docId, [pageId]);
    }
  }
  return pool;
}

/**
 * The leg. Rows are `score`'s documents first, then the unmatched ones in
 * pool order, cut to what `runLegs` asked for. A query that matches no page
 * answers an empty list: the leg ran. Limits are checked here, not per query.
 */
export function entityPoolLeg<Ctx, Doc>(
  o: EntityPoolLegInput<Ctx, Doc>,
): LegStrategy<Ctx, Pooled<Doc>, PoolSide> {
  const maxPages = positive("entityPoolLeg", "limits.pages", o.limits?.pages ?? 3);
  const perPage = positive("entityPoolLeg", "limits.perPage", o.limits?.perPage ?? 30);
  const maxPool = positive("entityPoolLeg", "limits.pool", o.limits?.pool ?? 60);
  return {
    run: async (ctx, take, signal) => {
      const pageIds = [...new Set(await o.pages(ctx, maxPages, signal))].slice(0, maxPages);
      signal?.throwIfAborted();
      const links = pageIds.length > 0 ? await o.links(ctx, pageIds, perPage, signal) : [];
      signal?.throwIfAborted();
      const pool = poolOf(pageIds, links, perPage, maxPool);
      const side = (matched: number) => ({ pages: pageIds.length, pooled: pool.size, matched });
      if (pool.size === 0) return { rows: [], side: side(0) };

      const rows = new Map<string, Pooled<Doc>>();
      // Keeps a pooled document's first row; anything else a dependency returns is ignored.
      const keep = (docs: readonly Doc[]) => {
        for (const doc of docs) {
          const id = o.docId(doc);
          const pooledFrom = pool.get(id);
          if (pooledFrom && !rows.has(id)) rows.set(id, { ...doc, pooledFrom });
        }
      };
      keep(await o.score(ctx, [...pool.keys()], take, signal));
      signal?.throwIfAborted();
      const matched = rows.size;
      if (o.unmatched && matched < take) {
        const rest = [...pool.keys()].filter((id) => !rows.has(id));
        const found = rest.length > 0 ? await o.unmatched(ctx, rest, signal) : [];
        const byId = new Map(found.map((doc) => [o.docId(doc), doc]));
        keep(rest.map((id) => byId.get(id)).filter((doc) => doc !== undefined));
      }
      return { rows: [...rows.values()].slice(0, take), side: side(matched) };
    },
  };
}

/** One link table: which column names the page, which the document. */
export interface PoolLinkTable {
  /** What follows `FROM`, joins included: `ident("app.mentions")`, or a fragment. */
  readonly table: Fragment | Trusted;
  readonly pageColumn: Fragment | Trusted;
  readonly docColumn: Fragment | Trusted;
  /** Predicates, ANDed, such as the document being live. Starts with neither `AND` nor `WHERE`. */
  readonly where?: Fragment;
  /** The order a page's links are kept in, such as sql`m.seen_at DESC, m.doc_id`. */
  readonly orderBy: Fragment;
}

export interface PooledLinksInput {
  readonly links: readonly PoolLinkTable[];
  readonly pageIds: readonly string[];
  readonly perPage: number;
  /** The page columns' type (`uuid`, `bigint`...): each bound id is cast to it. Default `text`. */
  readonly keyType?: string;
}

/**
 * The links of `pageIds` as {@link PoolLink} rows: `"pageId"` is the id as it
 * was passed in, `"docId"` the document column as text. At most `perPage` per
 * page: one `UNION ALL` arm per table, each ranked by its own `orderBy`.
 * Orders of different tables are not comparable, so a page with links in
 * several takes them in turn: each table's first link, then each table's
 * second. A document in several tables takes one place, its first. Within one
 * table rows are counted, not documents: a table with several rows per page
 * and document should be grouped in `table`.
 */
export function pooledLinks(input: PooledLinksInput): Fragment {
  if (input.links.length === 0) throw new Error("rootstock pooledLinks: at least one link table");
  const perPage = positive("pooledLinks", "perPage", input.perPage);
  const cast = checkKeyType(input.keyType ?? "text");
  const keys = JSON.stringify([...new Set(input.pageIds)]);
  const arms = input.links.map(
    (l, arm) => sql`SELECT asked.asked_id AS "pageId", (${l.docColumn})::text AS "docId",
         ${trusted(String(arm))} AS arm,
         row_number() OVER (PARTITION BY asked.asked_id ORDER BY ${l.orderBy}) AS n
    FROM ${l.table}
    JOIN (SELECT value AS asked_id, value::${cast} AS asked_key
            FROM jsonb_array_elements_text(${keys}::text::jsonb)) asked
      ON ${l.pageColumn} = asked.asked_key
   WHERE ${l.docColumn} IS NOT NULL${l.where ? sql` AND (${l.where})` : sql``}`,
  );
  return sql`SELECT p."pageId", p."docId" FROM (
  SELECT d.*, row_number() OVER (PARTITION BY d."pageId" ORDER BY d.n, d.arm) AS place FROM (
  SELECT DISTINCT ON (a."pageId", a."docId") a.* FROM (
  ${join(arms, "\n  UNION ALL\n  ")}
  ) a WHERE a.n <= ${perPage}::int
   ORDER BY a."pageId", a."docId", a.n, a.arm
  ) d
) p WHERE p.place <= ${perPage}::int
 ORDER BY p."pageId", p.place`;
}
