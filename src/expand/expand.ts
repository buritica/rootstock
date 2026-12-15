// Query expansion: one query in, the same query plus a few rewordings out,
// from one injected expander. Searching each and fusing the lists finds
// documents that name the thing differently from the searcher (a city for a
// region code, "health data" for "PHI"). No tables, no model client, no
// logging: the expander, the clock and the timers are the caller's.

import { raceDeadline } from "../serve/deadline.ts";
import type { Timers } from "../serve/types.ts";

/**
 * Rewordings of one query, best first. Called once per expansion; it should
 * stop work when `signal` aborts, though `expandQuery` does not wait for it.
 * What it returns is cleaned by `expandQuery`: blanks, repeats, the query
 * itself and anything past `max` or `maxChars` are dropped, not refused.
 */
export type Expander = (query: string, signal: AbortSignal) => Promise<readonly string[]>;

export interface ExpandOptions {
  readonly expander: Expander;
  /** At most this many rewordings are kept. Default 3. */
  readonly max?: number;
  /** A rewording longer than this, in characters, is dropped. Default 300. */
  readonly maxChars?: number;
  /** The expander's deadline, in milliseconds. Default 1,500. */
  readonly timeoutMs?: number;
  /** The injected timer shape `serve` uses; the deadline fires on it. */
  readonly timers: Timers;
  /** Monotonic milliseconds, for `ms`. Default `performance.now`. */
  readonly now?: () => number;
  /** The caller's own abort, e.g. the request's deadline. */
  readonly signal?: AbortSignal;
}

/** Why no rewordings were added. Only a failing expander or a bad answer carries an error. */
export type ExpandRefusal =
  /** `error` is what the expander threw or rejected with. */
  | { readonly reason: "expander_error"; readonly error: unknown }
  /** `error` says what was wrong with the answer: not a list, or an item not a string. */
  | { readonly reason: "bad_answer"; readonly error: Error }
  /** For `aborted`, the caller's own `signal.reason` says why. */
  | { readonly reason: "timeout" | "aborted" };

export type ExpandFailure = ExpandRefusal["reason"];

/**
 * `applied` with `added: 0` is an expander that answered nothing new (or a
 * blank query, which calls no expander): leave the latter out of a success rate.
 */
export type ExpandOutcome =
  | { readonly applied: true; readonly added: number; readonly ms: number }
  | (ExpandRefusal & { readonly applied: false; readonly ms: number });

export interface ExpandResult {
  /** The query first, as given, then each kept rewording. Never empty. */
  readonly queries: readonly string[];
  /** The kept rewordings alone. */
  readonly variants: readonly string[];
  readonly outcome: ExpandOutcome;
}

export const EXPAND_DEFAULT_MAX = 3;
export const EXPAND_DEFAULT_MAX_CHARS = 300;
export const EXPAND_DEFAULT_TIMEOUT_MS = 1500;

/** The longest delay `setTimeout` keeps; past it the timer fires at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

type Settled =
  | { readonly kind: "answer"; readonly value: readonly string[] }
  | { readonly kind: "refused"; readonly why: ExpandRefusal };

/** Case, spacing and Unicode form folded, so "Spot  instance" repeats "spot instance". */
const sameKey = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Asks the expander once for rewordings of `query`. Fails open: a thrown or
 * rejected expander, the deadline, the caller's abort, or an answer that is
 * not a list of strings gives back `[query]` alone, with `applied: false`
 * and the reason. The deadline aborts the expander's signal and wins even
 * against an expander that ignores it; its late settlement is swallowed.
 *
 * Throws only for a bad `max`, `maxChars` or `timeoutMs`: the caller's bugs,
 * not an expander failing.
 */
export async function expandQuery(query: string, o: ExpandOptions): Promise<ExpandResult> {
  const max = o.max ?? EXPAND_DEFAULT_MAX;
  const maxChars = o.maxChars ?? EXPAND_DEFAULT_MAX_CHARS;
  const timeoutMs = o.timeoutMs ?? EXPAND_DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError(`rootstock expandQuery: max must be a positive integer, got ${max}`);
  }
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError(
      `rootstock expandQuery: maxChars must be a positive integer, got ${maxChars}`,
    );
  }
  if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new RangeError(
      `rootstock expandQuery: timeoutMs must be above 0 and at most ${MAX_TIMEOUT_MS}, got ${timeoutMs}`,
    );
  }
  const now = o.now ?? (() => performance.now());
  const started = now();
  const alone = (why: ExpandRefusal): ExpandResult => ({
    queries: [query],
    variants: [],
    outcome: { applied: false, ...why, ms: now() - started },
  });
  if (sameKey(query) === "") {
    return { queries: [query], variants: [], outcome: { applied: true, added: 0, ms: 0 } };
  }
  if (o.signal?.aborted) return alone({ reason: "aborted" });

  const settled = await answerWithin(o, query, timeoutMs);
  if (settled.kind === "refused") return alone(settled.why);

  const answer = settled.value;
  if (!Array.isArray(answer)) {
    return alone({
      reason: "bad_answer",
      error: new Error(`expander returned ${typeof answer}, not an array`),
    });
  }
  const bad = answer.findIndex((v) => typeof v !== "string");
  if (bad !== -1) {
    return alone({
      reason: "bad_answer",
      error: new Error(`item ${bad} is ${typeof answer[bad]}, not a string`),
    });
  }
  const seen = new Set([sameKey(query)]);
  const variants: string[] = [];
  for (const raw of answer as readonly string[]) {
    if (variants.length === max) break;
    const text = raw.trim().replace(/\s+/g, " ");
    const key = sameKey(text);
    if (key === "" || text.length > maxChars || seen.has(key)) continue;
    seen.add(key);
    variants.push(text);
  }
  return {
    queries: [query, ...variants],
    variants,
    outcome: { applied: true, added: variants.length, ms: now() - started },
  };
}

/** Runs the expander once, raced against the deadline and the caller's abort. */
async function answerWithin(o: ExpandOptions, query: string, timeoutMs: number): Promise<Settled> {
  const controller = new AbortController();
  const { signal } = o;
  const aborted = Promise.withResolvers<Settled>();
  const onAbort = () => {
    aborted.resolve({ kind: "refused", why: { reason: "aborted" } });
    controller.abort(signal?.reason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  // Async, so an expander that throws before its first await settles like
  // one that rejects; a settlement after the race is lost is swallowed.
  const run = async () => o.expander(query, controller.signal);
  const answered = run().then<Settled, Settled>(
    (value) => ({ kind: "answer", value }),
    (error: unknown) => {
      controller.abort(error);
      return { kind: "refused", why: { reason: "expander_error", error } };
    },
  );
  try {
    const raced = await raceDeadline(
      o.timers,
      timeoutMs,
      Promise.race([answered, aborted.promise]),
      () => {
        controller.abort(
          new Error(`rootstock expandQuery: expander passed its ${timeoutMs} ms deadline`),
        );
      },
    );
    return raced === "timeout" ? { kind: "refused", why: { reason: "timeout" } } : raced.value;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
