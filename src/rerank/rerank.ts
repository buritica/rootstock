// One relevance ordering over a ranked list: a list in, the same list out,
// reordered by one injected scorer, with the scores. No tables, no model
// client, no logging: the scorer, the clock and the timers are the caller's.

import { raceDeadline } from "../serve/deadline.ts";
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
  /** The value items are ordered by, higher first; must be finite. Default: the raw score. */
  readonly combine?: (c: RerankCombineInput) => number;
  /** The injected timer shape `serve` uses; the deadline fires on it. */
  readonly timers: Timers;
  /** Monotonic milliseconds, for `ms`. Default `performance.now`. */
  readonly now?: () => number;
  /** The caller's own abort, e.g. the request's deadline. */
  readonly signal?: AbortSignal;
}

export type RerankFailure = RerankRefusal["reason"];

/** Why a rerank was not applied. Only a failing scorer or bad values carry an error. */
export type RerankRefusal =
  /** `error` is what the scorer threw or rejected with. */
  | { readonly reason: "scorer_error"; readonly error: unknown }
  /** `error` says what was wrong with the scores, or with what `combine` returned or threw. */
  | { readonly reason: "bad_scores"; readonly error: Error }
  /** For `aborted`, the caller's own `signal.reason` says why. */
  | { readonly reason: "timeout" | "aborted" };

/** An empty list is `applied` with `scored: 0` and no scorer call: leave it out of a success rate. */
export type RerankOutcome =
  | { readonly applied: true; readonly scored: number; readonly ms: number }
  | (RerankRefusal & { readonly applied: false; readonly ms: number });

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
  | { readonly kind: "refused"; readonly why: RerankRefusal };

/** The longest delay `setTimeout` keeps; past it the timer fires at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Reorders the first `depth` items of `items` by one scorer call. All or
 * nothing: a thrown or rejected scorer, the deadline, the caller's abort, a
 * wrong number of scores, a non-finite score or a `combine` that throws or
 * returns a non-finite value gives back `items` unchanged, with
 * `applied: false`, the reason and, for `scorer_error` and `bad_scores`, the
 * error. The deadline aborts the scorer's signal and wins even against a
 * scorer that ignores it; the scorer's late settlement is swallowed. A failed
 * scorer's signal is aborted too, so the calls it still had going stop.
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
  if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new RangeError(
      `rootstock rerank: timeoutMs must be above 0 and at most ${MAX_TIMEOUT_MS}, got ${timeoutMs}`,
    );
  }
  const now = o.now ?? (() => performance.now());
  const started = now();
  const unchanged = (why: RerankRefusal): RerankResult<T> => ({
    items,
    scores: [],
    outcome: { applied: false, ...why, ms: now() - started },
  });

  // Both cut before the await, so a caller changing `items` meanwhile cannot lose or repeat one.
  const head = items.slice(0, depth);
  const tail = items.slice(depth);
  if (head.length === 0) {
    return { items, scores: [], outcome: { applied: true, scored: 0, ms: now() - started } };
  }
  const candidates = head.map(o.candidate);
  // After `candidate`, which is app code and may abort: a listener added to an
  // aborted signal never fires.
  if (o.signal?.aborted) return unchanged({ reason: "aborted" });

  const settled = await scoreWithin(o, candidates, timeoutMs);
  if (settled.kind === "refused") return unchanged(settled.why);

  const scores = settled.value;
  const problem = badScores(scores, head.length);
  if (problem !== undefined) return unchanged({ reason: "bad_scores", error: new Error(problem) });

  let order: number[];
  try {
    order = rankBy(orderValues(scores, o.combine));
  } catch (cause) {
    const error = new Error(`combine failed: ${String(cause)}`, { cause });
    return unchanged({ reason: "bad_scores", error });
  }
  return {
    items: [...order.map((i) => head[i] as T), ...tail],
    scores: order.map((i) => scores[i] as number),
    outcome: { applied: true, scored: head.length, ms: now() - started },
  };
}

/** Indices of `values`, highest value first; equal values keep their order. */
function rankBy(values: readonly number[]): number[] {
  return values
    .map((value, index) => ({ value, index }))
    .sort((a, b) => b.value - a.value || a.index - b.index)
    .map((e) => e.index);
}

/** What items are ordered by: the raw scores, or `combine` over them. Throws what `combine` throws. */
function orderValues(
  scores: readonly number[],
  combine: ((c: RerankCombineInput) => number) | undefined,
): readonly number[] {
  if (combine === undefined) return scores;
  const scoreRank = new Map(rankBy(scores).map((index, rank) => [index, rank + 1]));
  return scores.map((score, i) => {
    const value = combine({ score, scoreRank: scoreRank.get(i) as number, priorRank: i + 1 });
    if (!Number.isFinite(value)) throw new Error(`returned ${value} for item ${i}`);
    return value;
  });
}

function badScores(scores: readonly number[], expected: number): string | undefined {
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
  const { signal } = o;
  const aborted = Promise.withResolvers<Settled>();
  const onAbort = () => {
    aborted.resolve({ kind: "refused", why: { reason: "aborted" } });
    controller.abort(signal?.reason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  // Async, so a scorer that throws before its first await settles like one
  // that rejects. Both outcomes are handled here, so a settlement after the
  // race is lost is swallowed.
  const run = async () => o.scorer(o.query, candidates, controller.signal);
  const scored = run().then<Settled, Settled>(
    (value) => ({ kind: "scores", value }),
    (error: unknown) => {
      controller.abort(error);
      return { kind: "refused", why: { reason: "scorer_error", error } };
    },
  );
  try {
    const raced = await raceDeadline(
      o.timers,
      timeoutMs,
      Promise.race([scored, aborted.promise]),
      () => {
        controller.abort(new Error(`rootstock rerank: scorer passed its ${timeoutMs} ms deadline`));
      },
    );
    return raced === "timeout" ? { kind: "refused", why: { reason: "timeout" } } : raced.value;
  } finally {
    signal?.removeEventListener("abort", onAbort);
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
 * Ids must be unique within each list: a repeated one reads as a move.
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
