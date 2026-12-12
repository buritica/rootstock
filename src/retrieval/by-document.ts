// Search results by document: a cap so one document cannot fill a leg's list,
// and fusion of named legs by document. Both work on any rows: the caller
// says which document a row belongs to, so they fit an app's own tables.

import { reciprocalRankFusion } from "./rrf.ts";
import { INTEGER_KEY, type LegStrategy } from "./run-legs.ts";
import { groupByBest } from "./vector.ts";

/** What `perDocument` reports beside the rows. */
export interface PerDocumentSide<S> {
  /** The wrapped leg's own side. */
  readonly inner: S;
  /**
   * True when the wrapped leg filled its whole over-fetch and still left
   * fewer than `take` rows: documents past the over-fetch may be missing.
   * False is proof of a full list only for a leg that returns every row it is
   * asked for, or up to a `cap` it was given. A leg that filters after a
   * capped scan (an HNSW scan with a `where`) returns fewer rows than its cap
   * and reads as finished: turn on iterative scans or raise the setting. A
   * leg whose own side says `incomplete: true` is believed.
   */
  readonly incomplete: boolean;
  /** Rows asked of the wrapped leg. */
  readonly asked: number;
  /** Rows it returned, before the cap per document. */
  readonly returned: number;
}

export interface PerDocumentOptions<Row> {
  /** The document a row belongs to. */
  readonly doc: (row: Row) => string;
  /** Rows kept per document, best first. Default 1. */
  readonly perDocument?: number;
  /**
   * How many rows to ask the wrapped leg for, given the rows wanted: at least
   * `take`. Default `take * 4`, so every search reads and holds four times
   * the rows; bound the caller's limit.
   */
  readonly fetch?: (take: number) => number;
  /**
   * The most rows the leg can return, when it has a ceiling of its own and
   * its side does not say so (`vectorLeg` does: leave `cap` out there). A
   * plain vector statement on an HNSW index stops at its scan's candidate setting
   * (`hnsw.ef_search`, 40 unless raised), which a `limit` of 10 already passes
   * (44). The leg is never asked for more, and filling the cap counts as a
   * full over-fetch, so `incomplete` can tell. It may be below `take`.
   */
  readonly cap?: number;
}

function rowsPerDocument(caller: string, per = 1): number {
  if (!Number.isInteger(per) || per < 1) {
    throw new RangeError(`rootstock ${caller}: perDocument must be a positive integer, got ${per}`);
  }
  return per;
}

/** An untyped SQL row can lack the column: refused, or the whole list would collapse to one document. */
function documentOf<Row>(caller: string, doc: (row: Row) => string): (row: Row) => string {
  return (row) => {
    const key = doc(row);
    if (key === undefined || key === null) {
      throw new TypeError(`rootstock ${caller}: doc returned ${key} for a row`);
    }
    return key;
  };
}

/** Whether a leg's side says rows may be missing (`vectorLeg`, `perDocument`). */
export const saysIncomplete = <S>(side: S): boolean =>
  typeof side === "object" && side !== null && "incomplete" in side && side.incomplete === true;

/**
 * Wraps a leg so its list holds at most `perDocument` rows per document, in
 * the wrapped leg's order: it over-fetches, keeps each document's first rows,
 * and answers the first `take` of what is left. A leg answering `null` stays
 * absent. The wrapped leg's own side moves to `side.inner`. The document cap
 * counts rows, so `take` (limit + 1 under `runLegs`) is a count of rows, and
 * with `perDocument` 1 a count of documents. Under `runLegs`, `truncated:
 * false` can also mean the over-fetch ran out: read `side.incomplete` too.
 */
export function perDocument<Ctx, Row, Side>(
  leg: LegStrategy<Ctx, Row, Side>,
  o: PerDocumentOptions<Row>,
): LegStrategy<Ctx, Row, PerDocumentSide<Side>> {
  const per = rowsPerDocument("perDocument", o.perDocument);
  const doc = documentOf("perDocument", o.doc);
  const fetch = o.fetch ?? ((take: number) => take * 4);
  const cap = o.cap ?? Number.POSITIVE_INFINITY;
  if (o.cap !== undefined && (!Number.isInteger(cap) || cap < 1)) {
    throw new RangeError(`rootstock perDocument: cap must be a positive integer, got ${cap}`);
  }
  return {
    async run(ctx, take, signal) {
      const want = fetch(take);
      if (!Number.isInteger(want) || want < take) {
        throw new RangeError(
          `rootstock perDocument: fetch(${take}) must be an integer of at least ${take}, got ${want}`,
        );
      }
      const asked = Math.min(want, cap);
      const answer = await leg.run(ctx, asked, signal);
      if (answer === null) return null;
      const seen = new Map<string, number>();
      const rows: Row[] = [];
      for (const row of answer.rows) {
        if (rows.length >= take) break;
        const d = doc(row);
        const n = seen.get(d) ?? 0;
        if (n >= per) continue;
        seen.set(d, n + 1);
        rows.push(row);
      }
      const returned = answer.rows.length;
      const incomplete = (returned >= asked || saysIncomplete(answer.side)) && rows.length < take;
      return { rows, side: { inner: answer.side, incomplete, asked, returned } };
    },
  };
}

export interface FuseByDocumentOptions<Row, Name extends string = string> {
  /** The document a row belongs to. */
  readonly doc: (row: Row) => string;
  /** Head damping, as in `reciprocalRankFusion`. Default 60. */
  readonly k?: number;
  /** Relative say of each named list. Default 1 for every list. */
  readonly weights?: Readonly<Partial<Record<Name, number>>>;
  /** Keep only the best `limit` documents. */
  readonly limit?: number;
  /** Rows kept per fused document, best rank first. Default 1. Above 1 needs `row`. */
  readonly perDocument?: number;
  /**
   * A row's identity across lists (a chunk id), so a chunk two legs both
   * found is kept once. Required when `perDocument` is above 1.
   */
  readonly row?: (row: Row) => string;
}

export interface FusedDocument<Row, Name extends string = string> {
  readonly doc: string;
  readonly score: number;
  /** The document's 1-based rank among the documents of each list that holds it, by list name. */
  readonly ranks: Readonly<Partial<Record<Name, number>>>;
  /**
   * Up to `perDocument` distinct rows across all lists: lowest document rank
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
 * deterministic. A list that is `undefined` is a leg that did not run: it adds
 * nothing, and its weight may stay set; a weight for a key that is not there
 * at all is refused. `runLegs` leaves such a leg's key out, so name each list:
 * `fuseByDocument({ lex: legs.lex?.items, vec: legs.vec?.items }, { doc })`,
 * and carry each leg's `side.incomplete` yourself. List names must not look
 * like integers, as in `runLegs`. A bad `k` or `limit` is refused by
 * `reciprocalRankFusion`, under its name. The lists stay as they are: fusion
 * is a separate answer an app opts into, beside its raw lists.
 */
export function fuseByDocument<Row, Name extends string>(
  lists: Readonly<Record<Name, readonly Row[] | undefined>>,
  o: FuseByDocumentOptions<Row, NoInfer<Name>>,
): FusedDocument<Row, Name>[] {
  const per = rowsPerDocument("fuseByDocument", o.perDocument);
  const { row: rowKey, weights = {} as Partial<Record<Name, number>> } = o;
  if (per > 1 && rowKey === undefined) {
    throw new RangeError(`rootstock fuseByDocument: perDocument ${per} needs \`row\``);
  }
  const names = Object.keys(lists) as Name[];
  for (const name of names) {
    if (INTEGER_KEY.test(name)) {
      throw new RangeError(`rootstock fuseByDocument: list name "${name}" looks like an integer`);
    }
  }
  for (const [name, weight] of Object.entries(weights) as [Name, number | undefined][]) {
    if (!Object.hasOwn(lists, name)) {
      throw new RangeError(`rootstock fuseByDocument: a weight names no list: "${name}"`);
    }
    if (weight !== undefined && !(weight >= 0)) {
      throw new RangeError(
        `rootstock fuseByDocument: weight for "${name}" must be >= 0, got ${weight}`,
      );
    }
  }
  const doc = documentOf("fuseByDocument", o.doc);
  const grouped = names.map((name) => {
    const rows: readonly Row[] = lists[name] ?? [];
    return groupByBest(rowKey === undefined ? rows : distinct(rows, rowKey), {
      key: doc,
      member: (row) => row,
      perGroup: per,
    });
  });
  return reciprocalRankFusion(
    names.map((name, i) => ({ items: grouped[i] ?? [], weight: weights[name] ?? 1 })),
    {
      key: (g) => g.key,
      ...(o.k === undefined ? {} : { k: o.k }),
      ...(o.limit === undefined ? {} : { limit: o.limit }),
    },
  ).map((f) => {
    // Integer keys iterate in ascending order, so these are in list order.
    const held = Object.entries(f.ranks).map(([list, rank]) => ({ list: Number(list), rank }));
    const rows = held
      .toSorted((a, b) => a.rank - b.rank || a.list - b.list)
      .flatMap((h) => grouped[h.list]?.[h.rank - 1]?.members ?? []);
    return {
      doc: f.item.key,
      score: f.score,
      ranks: Object.fromEntries(held.map((h) => [names[h.list], h.rank])) as Partial<
        Record<Name, number>
      >,
      rows: rowKey === undefined ? rows.slice(0, per) : distinct(rows, rowKey).slice(0, per),
    };
  });
}

/** The first of each key, in order. */
function distinct<Row>(rows: readonly Row[], key: (row: Row) => string): Row[] {
  return groupByBest(rows, { key, member: (row) => row }).flatMap((g) => g.members);
}
