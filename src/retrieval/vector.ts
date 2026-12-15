/**
 * The vector leg's builders (target §6): the query vector as a pgvector
 * literal, a ranked cosine statement, and the collapse of ranked rows to one
 * entry per owner.
 *
 * The statement orders by the distance expression itself, never by an alias
 * or a computed score, because that is the one form an ANN index (HNSW,
 * IVFFlat) can serve. A filter inside the statement runs before the limit, so
 * a narrow scope never starves the list on an exact scan; with an ANN index,
 * turn on pgvector's iterative scan or a filtered list can come back short.
 */
import { isIdentifier } from "../internal/slice.ts";
import { type Fragment, sql, trusted } from "./fragment.ts";

/**
 * `[a,b,c]`, the text form pgvector parses. Throws on a non-finite value, and
 * on the wrong width when `dims` is given: a NaN reaching the database fails
 * the whole statement, and a wrong width fails it with a less useful message.
 */
export function vectorLiteral(vector: readonly number[], dims?: number): string {
  if (vector.length === 0) throw new Error("rootstock vector: empty vector");
  if (dims !== undefined && vector.length !== dims) {
    throw new Error(`rootstock vector: ${vector.length} dimensions, expected ${dims}`);
  }
  if (!vector.every(Number.isFinite)) throw new Error("rootstock vector: non-finite value");
  return `[${vector.join(",")}]`;
}

export interface VectorRankedInput {
  /** The columns before the score. */
  readonly select: Fragment;
  /** What follows `FROM`, joins included. */
  readonly from: Fragment;
  /** The vector column, such as `v.embedding`. */
  readonly column: Fragment;
  /** The query vector, or its literal from {@link vectorLiteral}. Bound. */
  readonly vector: readonly number[] | string;
  /** The column's type: the literal is cast to it so the operator matches the index. */
  readonly cast: "vector" | "halfvec";
  /** Predicates, ANDed. Starts with neither `AND` nor `WHERE`. */
  readonly where?: Fragment;
  /**
   * `distance`: cosine distance (`<=>`), 0 is the same direction, lower is
   * better. `similarity`: `1 - distance`, higher is better. Either way the
   * rows come nearest first.
   */
  readonly score: "distance" | "similarity";
  /** The score column's name. Default `distance` or `similarity`. */
  readonly scoreAs?: string;
  /**
   * Tiebreak after the distance, such as `e.id`. An index orders by the
   * distance alone, so a tiebreak can make the planner skip it and sort (measured on PG16).
   */
  readonly tiebreak?: Fragment;
  readonly limit: number;
}

/**
 * `SELECT <select>, <score>::float8 AS <scoreAs> FROM <from> [WHERE <where>]
 * ORDER BY <column> <=> $v::<cast>[, tiebreak] LIMIT <limit>`.
 */
export function vectorRanked(input: VectorRankedInput): Fragment {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new Error(`rootstock vector: limit must be a positive integer, got ${input.limit}`);
  }
  const scoreAs = input.scoreAs ?? input.score;
  if (!isIdentifier(scoreAs))
    throw new Error(`rootstock vector: scoreAs ${JSON.stringify(scoreAs)}`);
  const literal = typeof input.vector === "string" ? input.vector : vectorLiteral(input.vector);
  const cast = trusted(input.cast === "halfvec" ? "halfvec" : "vector");
  const distance = sql`${input.column} <=> ${literal}::${cast}`;
  const score = input.score === "distance" ? sql`(${distance})` : sql`(1 - (${distance}))`;
  const where = input.where ? sql`\n WHERE ${input.where}` : sql``;
  const tiebreak = input.tiebreak ? sql`, ${input.tiebreak}` : sql``;
  return sql`SELECT ${input.select}, ${score}::float8 AS ${trusted(scoreAs)}
  FROM ${input.from}${where}
 ORDER BY ${distance}${tiebreak}
 LIMIT ${input.limit}`;
}

export interface Grouped<K, M> {
  readonly key: K;
  /** 1-based position of the group's best row in the input. */
  readonly rank: number;
  /** Up to `perGroup` members, best first. */
  readonly members: readonly M[];
}

/**
 * Collapses rows already in rank order to one entry per key (a chunk list to
 * one entry per document), keeping the order of each key's best row and up
 * to `perGroup` members per key, then the first `limit` groups.
 */
export function groupByBest<R, K, M>(
  rows: readonly R[],
  options: {
    readonly key: (row: R) => K;
    readonly member: (row: R) => M;
    readonly perGroup?: number;
    readonly limit?: number;
  },
): Grouped<K, M>[] {
  const perGroup = options.perGroup ?? 1;
  if (!Number.isInteger(perGroup) || perGroup < 1) {
    throw new Error(`rootstock groupByBest: perGroup must be a positive integer, got ${perGroup}`);
  }
  const groups = new Map<K, { rank: number; members: M[] }>();
  rows.forEach((row, i) => {
    const key = options.key(row);
    const g = groups.get(key);
    if (!g) groups.set(key, { rank: i + 1, members: [options.member(row)] });
    else if (g.members.length < perGroup) g.members.push(options.member(row));
  });
  const out = [...groups].map(([key, g]) => ({ key, rank: g.rank, members: g.members }));
  return options.limit === undefined ? out : out.slice(0, options.limit);
}
