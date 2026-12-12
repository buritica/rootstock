// Search results by document: a cap so one document cannot fill a leg's list,
// and fusion of named legs by document. Both work on any rows: the caller
// says which document a row belongs to, so they fit an app's own tables.

import { reciprocalRankFusion } from "./rrf.ts";
import type { LegStrategy } from "./run-legs.ts";
import { groupByBest } from "./vector.ts";

/** What `perDocument` reports beside the rows. */
export interface PerDocumentSide<S> {
  /** The wrapped leg's own side. */
  readonly inner: S;
  /**
   * True when the wrapped leg filled its whole over-fetch and still left
   * fewer than `take` documents: documents past the over-fetch may be missing,
   * so a short list here is not proof there are no more.
   */
  readonly incomplete: boolean;
}

export interface PerDocumentOptions<Row> {
  /** The document a row belongs to. */
  readonly doc: (row: Row) => string;
  /** Rows kept per document, best first. Default 1. */
  readonly perDocument?: number;
  /**
   * How many rows to ask the wrapped leg for, given the documents wanted.
   * Default `take * 4`. A vector leg on an HNSW index may return no more than
   * its scan's candidate setting (`hnsw.ef_search`, 40 unless raised).
   */
  readonly fetch?: (take: number) => number;
}

function rowsPerDocument(caller: string, per = 1): number {
  if (!Number.isInteger(per) || per < 1) {
    throw new RangeError(`rootstock ${caller}: perDocument must be a positive integer, got ${per}`);
  }
  return per;
}

/**
 * Wraps a leg so its list holds at most `perDocument` rows per document, in
 * the wrapped leg's order: it over-fetches, keeps each document's first rows,
 * and answers the first `take` of what is left. A leg answering `null` stays
 * absent. The document cap counts rows, so `take` (limit + 1 under `runLegs`)
 * is a count of rows, and with `perDocument` 1 a count of documents.
 */
export function perDocument<Ctx, Row, Side>(
  leg: LegStrategy<Ctx, Row, Side>,
  o: PerDocumentOptions<Row>,
): LegStrategy<Ctx, Row, PerDocumentSide<Side>> {
  const per = rowsPerDocument("perDocument", o.perDocument);
  const fetch = o.fetch ?? ((take: number) => take * 4);
  return {
    async run(ctx, take, signal) {
      const want = fetch(take);
      if (!Number.isInteger(want) || want < take) {
        throw new RangeError(
          `rootstock perDocument: fetch(${take}) must be an integer of at least ${take}, got ${want}`,
        );
      }
      const answer = await leg.run(ctx, want, signal);
      if (answer === null) return null;
      const seen = new Map<string, number>();
      const rows: Row[] = [];
      for (const row of answer.rows) {
        if (rows.length >= take) break;
        const d = o.doc(row);
        const n = seen.get(d) ?? 0;
        if (n >= per) continue;
        seen.set(d, n + 1);
        rows.push(row);
      }
      return {
        rows,
        side: { inner: answer.side, incomplete: answer.rows.length >= want && rows.length < take },
      };
    },
  };
}

export interface FuseByDocumentOptions<Row> {
  /** The document a row belongs to. */
  readonly doc: (row: Row) => string;
  /** Head damping, as in `reciprocalRankFusion`. Default 60. */
  readonly k?: number;
  /** Relative say of each named list. Default 1 for every list. */
  readonly weights?: Readonly<Record<string, number>>;
  /** Keep only the best `limit` documents. */
  readonly limit?: number;
  /** Rows kept per fused document, best rank first. Default 1. */
  readonly perDocument?: number;
}

export interface FusedDocument<Row> {
  readonly doc: string;
  readonly score: number;
  /** The document's 1-based rank among the documents of each list that holds it, by list name. */
  readonly ranks: Readonly<Record<string, number>>;
  /**
   * Up to `perDocument` of its rows across all lists: lowest document rank
   * first, then the list's declared order, then the row's place in its list.
   */
  readonly rows: readonly Row[];
}

/**
 * Reciprocal rank fusion by document over named lists. A document's rank in a
 * list counts documents, not rows: three chunks of one document above it do
 * not push the next document down to fourth. Its score is the sum over the
 * lists holding it of `weight / (k + rank)`. Ties break by the best single
 * rank, then by first appearance in declared list order, so the result is
 * deterministic. The lists stay as they are: fusion is a separate answer an
 * app opts into, beside its raw lists.
 */
export function fuseByDocument<Row>(
  lists: Readonly<Record<string, readonly Row[]>>,
  o: FuseByDocumentOptions<Row>,
): FusedDocument<Row>[] {
  const per = rowsPerDocument("fuseByDocument", o.perDocument);
  for (const name of Object.keys(o.weights ?? {})) {
    if (!Object.hasOwn(lists, name)) {
      throw new RangeError(`rootstock fuseByDocument: a weight names no list: "${name}"`);
    }
  }
  const names = Object.keys(lists);
  const grouped = Object.values(lists).map((rows) =>
    groupByBest(rows, { key: o.doc, member: (row) => row, perGroup: per }),
  );
  return reciprocalRankFusion(
    grouped.map((items, i) => ({ items, weight: o.weights?.[names[i] as string] ?? 1 })),
    {
      key: (g) => g.key,
      ...(o.k === undefined ? {} : { k: o.k }),
      ...(o.limit === undefined ? {} : { limit: o.limit }),
    },
  ).map((f) => {
    // Integer keys iterate in ascending order, so these are in list order.
    const held = Object.entries(f.ranks).map(([list, rank]) => ({ list: Number(list), rank }));
    return {
      doc: f.item.key,
      score: f.score,
      ranks: Object.fromEntries(held.map((h) => [names[h.list], h.rank])),
      rows: held
        .sort((a, b) => a.rank - b.rank || a.list - b.list)
        .flatMap((h) => grouped[h.list]?.[h.rank - 1]?.members ?? [])
        .slice(0, per),
    };
  });
}
