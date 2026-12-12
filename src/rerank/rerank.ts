// One relevance ordering over a ranked list: a list in, the same list out,
// reordered by one injected scorer, with the scores. No tables, no model
// client, no logging: the scorer, the clock and the timers are the caller's.

import type { Timers } from "../serve/types.ts";

/** What the scorer sees of one item: an id the caller can trace, and the text to score. */
export interface RerankCandidate {
  readonly id: string;
  readonly text: string;
}

/**
 * Scores every candidate for one query, in order: one finite number each,
 * higher is more relevant. Called once per rerank with the whole candidate
 * set, so batching, retries and provider limits belong to the scorer. It
 * should stop work when `signal` aborts; `rerank` does not wait for it.
 */
export type Scorer = (
  query: string,
  candidates: readonly RerankCandidate[],
  signal: AbortSignal,
) => Promise<readonly number[]>;

/** What `combine` gets for one scored item. Ranks are 1-based. */
export interface RerankCombineInput {
  /** The scorer's raw score. */
  readonly score: number;
  /** The item's rank by raw score among the scored items (ties keep prior order). */
  readonly scoreRank: number;
  /** The item's rank in the input list. */
  readonly priorRank: number;
}

export interface RerankOptions<T> {
  readonly query: string;
  readonly scorer: Scorer;
  /** Turns an item into what the scorer reads. Called for the first `depth` items only. */
  readonly candidate: (item: T) => RerankCandidate;
  /** How many leading items are scored; the rest keep their order after them. Default 100. */
  readonly depth?: number;
  /** The scorer's deadline, in milliseconds. Default 1,500. */
  readonly timeoutMs?: number;
  /** The value items are ordered by, higher first. Default: the raw score. */
  readonly combine?: (c: RerankCombineInput) => number;
  /** The injected timer shape `serve` uses; the deadline fires on it. */
  readonly timers: Timers;
  /** Monotonic milliseconds, for `ms`. Default `performance.now`. */
  readonly now?: () => number;
  /** The caller's own abort, e.g. the request's deadline. */
  readonly signal?: AbortSignal;
}

export type RerankFailure = "timeout" | "scorer_error" | "bad_scores" | "aborted";

export type RerankOutcome =
  | { readonly applied: true; readonly scored: number; readonly ms: number }
  | {
      readonly applied: false;
      readonly reason: RerankFailure;
      /** The scorer's error, or what was wrong with its scores. */
      readonly error?: unknown;
      readonly ms: number;
    };

export interface RerankResult<T> {
  readonly items: readonly T[];
  /** Raw scorer scores aligned with the first `outcome.scored` returned items; empty when not applied. */
  readonly scores: readonly number[];
  readonly outcome: RerankOutcome;
}

export const RERANK_DEFAULT_DEPTH = 100;
export const RERANK_DEFAULT_TIMEOUT_MS = 1500;

type Settled =
  | { readonly kind: "scores"; readonly value: readonly number[] }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" };

/**
 * Reorders the first `depth` items of `items` by one scorer call. All or
 * nothing: a thrown or rejected scorer, the deadline, the caller's abort, a
 * wrong number of scores or a non-finite score (or `combine` value) returns
 * `items` unchanged, with `applied: false`, the reason and the error. The
 * deadline aborts the scorer's signal and wins even against a scorer that
 * ignores it; the scorer's late settlement is swallowed.
 *
 * Throws only for a bad `depth` or `timeoutMs`, or when `candidate` throws:
 * those are the caller's bugs, not a scorer failing.
 */
export async function rerank<T>(
  items: readonly T[],
  o: RerankOptions<T>,
): Promise<RerankResult<T>> {
  const depth = o.depth ?? RERANK_DEFAULT_DEPTH;
  const timeoutMs = o.timeoutMs ?? RERANK_DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(depth) || depth < 1) {
    throw new RangeError(`rootstock rerank: depth must be a positive integer, got ${depth}`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`rootstock rerank: timeoutMs must be a positive number, got ${timeoutMs}`);
  }
  const now = o.now ?? (() => performance.now());
  const started = now();
  const unchanged = (reason: RerankFailure, error?: unknown): RerankResult<T> => ({
    items,
    scores: [],
    outcome:
      error === undefined
        ? { applied: false, reason, ms: now() - started }
        : { applied: false, reason, error, ms: now() - started },
  });

  const head = items.slice(0, depth);
  if (head.length === 0) {
    return { items, scores: [], outcome: { applied: true, scored: 0, ms: now() - started } };
  }
  if (o.signal?.aborted) return unchanged("aborted");
  const candidates = head.map(o.candidate);

  const settled = await scoreWithin(o, candidates, timeoutMs);
  if (settled.kind === "timeout") return unchanged("timeout");
  if (settled.kind === "aborted") return unchanged("aborted");
  if (settled.kind === "error") return unchanged("scorer_error", settled.error);

  const scores = settled.value;
  const problem = badScores(scores, head.length);
  if (problem !== undefined) return unchanged("bad_scores", new Error(problem));

  const byScore = head.map((_, i) => i).sort((a, b) => cmp(scores[b], scores[a]) || a - b);
  const scoreRank = new Array<number>(head.length);
  byScore.forEach((index, rank) => {
    scoreRank[index] = rank + 1;
  });
  const combined = head.map((_, i) => {
    const score = scores[i] as number;
    return o.combine === undefined
      ? score
      : o.combine({ score, scoreRank: scoreRank[i] as number, priorRank: i + 1 });
  });
  const badCombine = combined.findIndex((v) => !Number.isFinite(v));
  if (badCombine !== -1) {
    return unchanged(
      "bad_scores",
      new Error(`combine returned ${combined[badCombine]} for item ${badCombine}`),
    );
  }
  const order = head.map((_, i) => i).sort((a, b) => cmp(combined[b], combined[a]) || a - b);
  return {
    items: [...order.map((i) => head[i] as T), ...items.slice(head.length)],
    scores: order.map((i) => scores[i] as number),
    outcome: { applied: true, scored: head.length, ms: now() - started },
  };
}

function cmp(a: number | undefined, b: number | undefined): number {
  return (a as number) - (b as number);
}

function badScores(scores: unknown, expected: number): string | undefined {
  if (!Array.isArray(scores)) return `scorer returned ${typeof scores}, not an array`;
  if (scores.length !== expected) {
    return `scorer returned ${scores.length} scores for ${expected} candidates`;
  }
  const bad = scores.findIndex((s) => typeof s !== "number" || !Number.isFinite(s));
  return bad === -1 ? undefined : `score ${bad} is ${String(scores[bad])}, not a finite number`;
}

/** Runs the scorer once, raced against the deadline and the caller's abort. */
async function scoreWithin<T>(
  o: RerankOptions<T>,
  candidates: readonly RerankCandidate[],
  timeoutMs: number,
): Promise<Settled> {
  const controller = new AbortController();
  let cancelTimer: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  let work: Promise<readonly number[]>;
  try {
    work = Promise.resolve(o.scorer(o.query, candidates, controller.signal));
  } catch (error) {
    return { kind: "error", error };
  }
  // The race may be won by the deadline or the abort: the scorer's own
  // settlement after that must not surface as an unhandled rejection.
  work.catch(() => {});
  try {
    return await Promise.race<Settled>([
      work.then(
        (value) => ({ kind: "scores", value }),
        (error: unknown) => ({ kind: "error", error }),
      ),
      new Promise<Settled>((resolve) => {
        cancelTimer = o.timers.set(timeoutMs, () => {
          controller.abort(
            new Error(`rootstock rerank: scorer passed its ${timeoutMs} ms deadline`),
          );
          resolve({ kind: "timeout" });
        });
      }),
      new Promise<Settled>((resolve) => {
        const signal = o.signal;
        if (signal === undefined) return;
        onAbort = () => {
          controller.abort(signal.reason);
          resolve({ kind: "aborted" });
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    cancelTimer?.();
    if (onAbort !== undefined) o.signal?.removeEventListener("abort", onAbort);
  }
}

/** One item whose position changed. Positions are 0-based; -1 means not in that list's first `n`. */
export interface RerankMove {
  readonly id: string;
  readonly from: number;
  readonly to: number;
}

/**
 * Pure: which ids changed position within the first `n` of either list, for
 * an app that reranks in shadow and logs. Lists the ids of `after`'s first
 * `n` in order, then ids that left `before`'s first `n`. An id outside a
 * list's first `n` reads -1 there; an id that kept its position is left out.
 */
export function moves(
  before: readonly string[],
  after: readonly string[],
  n: number,
): readonly RerankMove[] {
  const top = (list: readonly string[]) => list.slice(0, Math.max(0, n));
  const b = top(before);
  const a = top(after);
  const out: RerankMove[] = [];
  a.forEach((id, to) => {
    const from = b.indexOf(id);
    if (from !== to) out.push({ id, from, to });
  });
  for (const [from, id] of b.entries()) {
    if (!a.includes(id)) out.push({ id, from, to: -1 });
  }
  return out;
}
