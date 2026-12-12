import { describe, expect, test } from "bun:test";
import { fakeTime } from "../serve/fakes.test-support.ts";
import {
  moves,
  RERANK_DEFAULT_DEPTH,
  RERANK_DEFAULT_TIMEOUT_MS,
  type RerankCandidate,
  type RerankCombineInput,
  rerank,
  type Scorer,
} from "./rerank.ts";

interface Hit {
  readonly id: string;
  readonly text: string;
}
const hits = (...ids: string[]): Hit[] => ids.map((id) => ({ id, text: `text ${id}` }));
const candidate = (h: Hit): RerankCandidate => h;
const ids = (xs: readonly Hit[]) => xs.map((h) => h.id);
const byTable =
  (table: Record<string, number>): Scorer =>
  async (_q, cs) =>
    cs.map((c) => table[c.id] ?? 0);

function base(scorer: Scorer) {
  const time = fakeTime();
  return {
    time,
    opts: { query: "q", scorer, candidate, timers: time, now: () => time.monotonic() },
  };
}

describe("rerank", () => {
  test("orders by score, highest first, and returns aligned raw scores", async () => {
    const { opts } = base(byTable({ a: 0.1, b: 0.9, c: 0.5 }));
    const r = await rerank(hits("a", "b", "c"), opts);
    expect(ids(r.items)).toEqual(["b", "c", "a"]);
    expect(r.scores).toEqual([0.9, 0.5, 0.1]);
    expect(r.outcome).toMatchObject({ applied: true, scored: 3 });
  });

  test("ties keep prior order: the sort is total", async () => {
    const { opts } = base(byTable({ a: 1, b: 2, c: 1, d: 2 }));
    const r = await rerank(hits("a", "b", "c", "d"), opts);
    expect(ids(r.items)).toEqual(["b", "d", "a", "c"]);
  });

  test("scores only the first depth items, in one call; the tail keeps its order after them", async () => {
    const calls: string[][] = [];
    const scorer: Scorer = async (_q, cs) => {
      calls.push(cs.map((c) => c.id));
      return cs.map((_, i) => i);
    };
    const { opts } = base(scorer);
    const r = await rerank(hits("a", "b", "c", "d", "e"), { ...opts, depth: 3 });
    expect(calls).toEqual([["a", "b", "c"]]);
    expect(ids(r.items)).toEqual(["c", "b", "a", "d", "e"]);
    expect(r.scores).toEqual([2, 1, 0]);
    expect(r.outcome).toMatchObject({ applied: true, scored: 3 });
  });

  test("an empty list never calls the scorer", async () => {
    let called = false;
    const { opts } = base(async () => {
      called = true;
      return [];
    });
    const r = await rerank([], opts);
    expect(called).toBe(false);
    expect(r.outcome).toMatchObject({ applied: true, scored: 0 });
  });

  test("combine gets the raw score and both ranks, and decides the order", async () => {
    const seen: RerankCombineInput[] = [];
    const { opts } = base(byTable({ a: 0.2, b: 0.9, c: 0.5 }));
    const r = await rerank(hits("a", "b", "c"), {
      ...opts,
      combine: (c) => {
        seen.push(c);
        return -c.priorRank; // keep the prior order
      },
    });
    expect(seen).toEqual([
      { score: 0.2, scoreRank: 3, priorRank: 1 },
      { score: 0.9, scoreRank: 1, priorRank: 2 },
      { score: 0.5, scoreRank: 2, priorRank: 3 },
    ]);
    expect(ids(r.items)).toEqual(["a", "b", "c"]);
    expect(r.scores).toEqual([0.2, 0.9, 0.5]);
  });

  describe("fails open, returning the input unchanged", () => {
    const input = hits("a", "b", "c");

    test("a scorer that rejects: scorer_error with its error", async () => {
      const boom = new Error("revoked key");
      const { opts } = base(async () => {
        throw boom;
      });
      const r = await rerank(input, opts);
      expect(r.items).toBe(input);
      expect(r.scores).toEqual([]);
      expect(r.outcome).toMatchObject({ applied: false, reason: "scorer_error", error: boom });
    });

    test("a scorer that throws synchronously: scorer_error", async () => {
      const boom = new Error("sync");
      const { opts } = base(() => {
        throw boom;
      });
      const r = await rerank(input, opts);
      expect(r.items).toBe(input);
      expect(r.outcome).toMatchObject({ applied: false, reason: "scorer_error", error: boom });
    });

    test.each([
      ["too few", [1, 2]],
      ["too many", [1, 2, 3, 4]],
      ["NaN", [1, Number.NaN, 3]],
      ["Infinity", [1, Number.POSITIVE_INFINITY, 3]],
      ["a string", [1, "2", 3]],
      ["not an array", { 0: 1 }],
    ])("bad scores (%s): bad_scores", async (_label, scores) => {
      const { opts } = base((async () => scores) as Scorer);
      const r = await rerank(input, opts);
      expect(r.items).toBe(input);
      expect(r.outcome).toMatchObject({ applied: false, reason: "bad_scores" });
      if (r.outcome.applied || r.outcome.reason !== "bad_scores") throw new Error("narrow");
      expect(r.outcome.error.message).not.toBe("");
    });

    test("a non-finite combine value: bad_scores", async () => {
      const { opts } = base(byTable({ a: 1, b: 2, c: 3 }));
      const r = await rerank(input, { ...opts, combine: () => Number.NaN });
      expect(r.items).toBe(input);
      expect(r.outcome).toMatchObject({ applied: false, reason: "bad_scores" });
    });

    test("a combine that throws: bad_scores with the throw as its cause", async () => {
      const boom = new Error("bug");
      const { opts } = base(byTable({ a: 1, b: 2, c: 3 }));
      const r = await rerank(input, {
        ...opts,
        combine: () => {
          throw boom;
        },
      });
      expect(r.items).toBe(input);
      expect(r.outcome).toMatchObject({
        applied: false,
        reason: "bad_scores",
        error: { cause: boom },
      });
    });

    test("a failed scorer's signal aborts with its error; a good one's does not", async () => {
      const signals: AbortSignal[] = [];
      const boom = new Error("revoked key");
      const failing = base(async (_q, _cs, s) => {
        signals.push(s);
        throw boom;
      });
      await rerank(input, failing.opts);
      const good = base(async (_q, cs, s) => {
        signals.push(s);
        return cs.map(() => 1);
      });
      await rerank(input, good.opts);
      expect(signals[0]?.reason).toBe(boom);
      expect(signals[1]?.aborted).toBe(false);
    });

    test("the deadline wins against a scorer that ignores its signal, and aborts that signal", async () => {
      let signal: AbortSignal | undefined;
      let rejectLate: ((e: Error) => void) | undefined;
      const { time, opts } = base((_q, _cs, s) => {
        signal = s;
        return new Promise((_resolve, reject) => {
          rejectLate = reject;
        });
      });
      const pending = rerank(input, { ...opts, timeoutMs: 1500 });
      time.advance(1499);
      expect(signal?.aborted).toBe(false);
      time.advance(1);
      const r = await pending;
      expect(signal?.reason).toMatchObject({
        message: expect.stringContaining("1500 ms deadline"),
      });
      expect(r.items).toBe(input);
      expect(r.outcome).toMatchObject({ applied: false, reason: "timeout", ms: 1500 });
      expect(time.pending()).toBe(0);
      // A late rejection is swallowed: no unhandled rejection fails this test.
      rejectLate?.(new Error("late"));
      await Bun.sleep(0);
    });

    test("the caller's abort: aborted, and the scorer's signal aborts with it", async () => {
      let signal: AbortSignal | undefined;
      const caller = new AbortController();
      const { time, opts } = base((_q, _cs, s) => {
        signal = s;
        return new Promise(() => {});
      });
      const pending = rerank(input, { ...opts, signal: caller.signal });
      const why = new Error("request deadline");
      caller.abort(why);
      const r = await pending;
      expect(signal?.reason).toBe(why);
      expect(r.items).toBe(input);
      expect(r.outcome).toMatchObject({ applied: false, reason: "aborted" });
      expect(time.pending()).toBe(0);
    });

    test("an abort raised while the scorer is being called still counts", async () => {
      const caller = new AbortController();
      const { opts } = base(() => {
        caller.abort();
        return new Promise(() => {});
      });
      const r = await rerank(input, { ...opts, signal: caller.signal });
      expect(r.outcome).toMatchObject({ applied: false, reason: "aborted" });
    });

    test("an abort raised by candidate counts", async () => {
      const caller = new AbortController();
      const { opts } = base(byTable({ a: 1, b: 2, c: 3 }));
      const r = await rerank(input, {
        ...opts,
        signal: caller.signal,
        candidate: (h) => {
          caller.abort();
          return candidate(h);
        },
      });
      expect(r.outcome).toMatchObject({ applied: false, reason: "aborted" });
    });

    test("a signal already aborted never calls the scorer", async () => {
      let called = false;
      const { opts } = base(async (_q, cs) => {
        called = true;
        return cs.map(() => 1);
      });
      const r = await rerank(input, { ...opts, signal: AbortSignal.abort() });
      expect(called).toBe(false);
      expect(r.outcome).toMatchObject({ applied: false, reason: "aborted" });
    });
  });

  test("a scorer that finishes in time leaves no timer and no abort listener", async () => {
    let signal: AbortSignal | undefined;
    const caller = new AbortController();
    const { time, opts } = base(async (_q, cs, s) => {
      signal = s;
      return cs.map(() => 1);
    });
    await rerank(hits("a"), { ...opts, signal: caller.signal });
    expect(time.pending()).toBe(0);
    const settled = signal?.reason;
    caller.abort(new Error("after the fact"));
    expect(signal?.reason).toBe(settled);
  });

  test("defaults: the query goes through, 100 items are scored, the deadline is 1,500 ms", async () => {
    let asked: { query: string; n: number } | undefined;
    const { time, opts } = base((query, cs) => {
      asked = { query, n: cs.length };
      return new Promise(() => {});
    });
    const many = hits(...Array.from({ length: RERANK_DEFAULT_DEPTH + 1 }, (_, i) => `h${i}`));
    const pending = rerank(many, opts);
    expect(asked).toEqual({ query: "q", n: 100 });
    time.advance(RERANK_DEFAULT_TIMEOUT_MS);
    expect((await pending).outcome).toMatchObject({ reason: "timeout", ms: 1500 });
  });

  test("a caller changing its array while scoring neither loses nor repeats an item", async () => {
    const list = hits("a", "b", "c");
    const before = [...list];
    const { opts } = base(async (_q, cs) => {
      list.unshift(...hits("new"));
      return cs.map((_, i) => i);
    });
    const r = await rerank(list, { ...opts, depth: 2 });
    expect([...r.items]).toEqual([before[1], before[0], before[2]] as typeof list);
  });

  test("ms is measured on the default monotonic clock when none is given", async () => {
    const { time } = base(byTable({}));
    const r = await rerank(hits("a"), {
      query: "q",
      candidate,
      timers: time,
      scorer: async () => {
        await Bun.sleep(5);
        return [1];
      },
    });
    expect(r.outcome.ms).toBeGreaterThan(0);
    expect(r.outcome.ms).toBeLessThan(5000);
  });

  test("refuses a bad depth or timeout before scoring", async () => {
    const { opts } = base(byTable({}));
    await expect(rerank(hits("a"), { ...opts, depth: 0 })).rejects.toThrow(/depth/);
    await expect(rerank(hits("a"), { ...opts, depth: 1.5 })).rejects.toThrow(/depth/);
    await expect(rerank(hits("a"), { ...opts, timeoutMs: 0 })).rejects.toThrow(/timeoutMs/);
    await expect(rerank(hits("a"), { ...opts, timeoutMs: Number.NaN })).rejects.toThrow(
      /timeoutMs/,
    );
    await expect(rerank(hits("a"), { ...opts, timeoutMs: 3e9 })).rejects.toThrow(/timeoutMs/);
    const max = await rerank(hits("a"), { ...opts, timeoutMs: 2 ** 31 - 1 });
    expect(max.outcome.applied).toBe(true);
  });
});

describe("moves", () => {
  test("lists ids that changed position within the first n, entries then exits", () => {
    expect(moves(["a", "b", "c", "d"], ["c", "b", "a", "d"], 3)).toEqual([
      { id: "c", from: 2, to: 0 },
      { id: "a", from: 0, to: 2 },
    ]);
    expect(moves(["a", "b", "c", "d"], ["d", "a", "b", "c"], 2)).toEqual([
      { id: "d", from: -1, to: 0 },
      { id: "a", from: 0, to: 1 },
      { id: "b", from: 1, to: -1 },
    ]);
  });

  test("an unchanged list has no moves; n of 0 has none", () => {
    expect(moves(["a", "b"], ["a", "b"], 2)).toEqual([]);
    expect(moves(["a", "b"], ["b", "a"], 0)).toEqual([]);
    expect(moves(["a", "b"], ["b", "a"], -1)).toEqual([]);
  });
});
