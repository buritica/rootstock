import { describe, expect, test } from "bun:test";
import {
  type LegAnswer,
  type LegStrategy,
  runLegs,
  type StageWrapper,
  searchPipeline,
} from "./run-legs.ts";

type Row = { id: string };
const rows = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));

/** A leg that records when it ran and returns `n` rows. */
function leg(
  name: string,
  n: number,
  log: string[],
  side?: { tag: string },
): LegStrategy<object, Row, { tag: string } | undefined> {
  return {
    run: async (_ctx, take) => {
      log.push(`${name}:start:${take}`);
      await Promise.resolve();
      log.push(`${name}:end`);
      return { rows: rows(n), side };
    },
  };
}

describe("runLegs", () => {
  test("asks each leg for limit + 1 and cuts it, truncated only when the extra row came back", async () => {
    const log: string[] = [];
    const a = await runLegs(
      {},
      { full: leg("full", 4, log), short: leg("short", 3, log) },
      { limit: 3 },
    );
    expect(a.full?.items).toHaveLength(3);
    expect(a.full?.truncated).toBe(true);
    expect(a.short?.items).toHaveLength(3);
    expect(a.short?.truncated).toBe(false);
    expect(log.filter((l) => l.includes("start"))).toEqual(["full:start:4", "short:start:4"]);
  });

  test("serial runs stages one at a time in declared order, steps included", async () => {
    const log: string[] = [];
    let embedded = false;
    const a = await runLegs(
      {},
      {
        fts: leg("fts", 1, log),
        embed: {
          step: async () => {
            log.push("embed");
            embedded = true;
          },
        },
        vector: leg("vector", 1, log, { tag: "v" }),
      },
      { limit: 5 },
    );
    expect(log).toEqual(["fts:start:6", "fts:end", "embed", "vector:start:6", "vector:end"]);
    expect(embedded).toBe(true);
    expect(Object.keys(a)).toEqual(["fts", "vector"]);
    expect(a.vector?.side).toEqual({ tag: "v" });
  });

  test("concurrent starts every leg before any finishes", async () => {
    const log: string[] = [];
    await runLegs(
      {},
      { a: leg("a", 1, log), b: leg("b", 1, log) },
      { limit: 2, order: "concurrent" },
    );
    expect(log.slice(0, 2)).toEqual(["a:start:3", "b:start:3"]);
  });

  test("concurrent maps each answer back to its own leg when they finish out of order", async () => {
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const done: string[] = [];
    const a = await runLegs(
      {},
      {
        first: {
          run: async () => {
            await firstGate;
            done.push("first");
            return { rows: [{ id: "first-row" }], side: { tag: "first" } };
          },
        },
        second: {
          run: async () => {
            done.push("second");
            releaseFirst();
            return {
              rows: [{ id: "second-row" }, { id: "second-row-2" }],
              side: { tag: "second" },
            };
          },
        },
      },
      { limit: 5, order: "concurrent" },
    );
    expect(done).toEqual(["second", "first"]);
    expect(a.first).toEqual({
      items: [{ id: "first-row" }],
      truncated: false,
      side: { tag: "first" },
    });
    expect(a.second).toEqual({
      items: [{ id: "second-row" }, { id: "second-row-2" }],
      truncated: false,
      side: { tag: "second" },
    });
  });

  test("a leg rejecting in concurrent order rejects the run only after every sibling settled", async () => {
    const events: string[] = [];
    let releaseSlow = () => {};
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const run = runLegs(
      {},
      {
        bad: {
          run: async () => {
            events.push("bad:rejects");
            // The slow sibling is still running when this leg fails.
            setTimeout(releaseSlow, 5);
            throw new Error("bang");
          },
        },
        slow: {
          run: async () => {
            await slowGate;
            events.push("slow:done");
            return { rows: [], side: undefined };
          },
        },
      },
      { limit: 1, order: "concurrent" },
    ).catch((e: unknown) => {
      events.push("run:rejected");
      throw e;
    });
    await expect(run).rejects.toThrow("bang");
    expect(events).toEqual(["bad:rejects", "slow:done", "run:rejected"]);
  });

  test("with several failing legs in concurrent order, the first in declared order is thrown", async () => {
    const first = new Error("first declared");
    const second = new Error("second declared");
    const run = runLegs(
      {},
      {
        a: {
          run: async () => {
            // Fails last in time, first in declared order.
            await new Promise((r) => setTimeout(r, 5));
            throw first;
          },
        },
        b: { run: async () => Promise.reject(second) },
      },
      { limit: 1, order: "concurrent" },
    );
    await expect(run).rejects.toBe(first);
  });

  test("accepts legs with non-object rows and sides, and types each answer precisely", async () => {
    const ids: LegStrategy<object, string, boolean> = {
      run: async () => ({ rows: ["x", "y", "z"], side: true }),
    };
    const plain: LegStrategy<object, number, undefined> = {
      run: async () => ({ rows: [1], side: undefined }),
    };
    const answers = await runLegs({}, { ids, plain }, { limit: 2 });
    // Type-level: these assignments fail to typecheck if Row/Side are widened or rejected.
    const items: string[] = answers.ids?.items ?? [];
    const side: boolean = answers.ids?.side ?? false;
    const typed: LegAnswer<string, boolean> | undefined = answers.ids;
    const nums: number[] = answers.plain?.items ?? [];
    const none: undefined = answers.plain?.side;
    expect(items).toEqual(["x", "y"]);
    expect(side).toBe(true);
    expect(typed?.truncated).toBe(true);
    expect(nums).toEqual([1]);
    expect(none).toBeUndefined();
  });

  test("a leg that answers null is absent; the answer keeps declared order", async () => {
    const log: string[] = [];
    const a = await runLegs(
      {},
      {
        first: leg("first", 0, log),
        skipped: { run: async () => null },
        last: leg("last", 2, log),
      },
      { limit: 2 },
    );
    expect(Object.keys(a)).toEqual(["first", "last"]);
    expect("skipped" in a).toBe(false);
    expect(a.first).toEqual({ items: [], truncated: false, side: undefined });
  });

  test("refuses a step in concurrent order, an integer-like name and a bad limit before running anything", async () => {
    const log: string[] = [];
    const step = { step: async () => void log.push("step") };
    await expect(
      runLegs({}, { a: leg("a", 1, log), s: step }, { limit: 1, order: "concurrent" }),
    ).rejects.toThrow('step "s" needs serial order');
    await expect(runLegs({}, { "1": leg("one", 1, log) }, { limit: 1 })).rejects.toThrow(
      "looks like an integer",
    );
    await expect(runLegs({}, { a: leg("a", 1, log) }, { limit: 1.5 })).rejects.toThrow(
      "non-negative integer",
    );
    expect(log).toEqual([]);
  });

  test("passes the context to every stage", async () => {
    const ctx = { seen: [] as string[] };
    await runLegs(
      ctx,
      {
        a: {
          run: async (c: typeof ctx) => {
            c.seen.push("a");
            return { rows: [], side: undefined };
          },
        },
        s: { step: async (c: typeof ctx) => void c.seen.push("s") },
      },
      { limit: 1 },
    );
    expect(ctx.seen).toEqual(["a", "s"]);
  });

  test("around wraps every stage by name, in run order, and sees each stage's result", async () => {
    const log: string[] = [];
    const spans: string[] = [];
    const a = await runLegs(
      {},
      {
        fts: leg("fts", 3, log),
        embed: { step: async () => void log.push("embed") },
        vector: leg("vector", 1, log),
      },
      {
        limit: 2,
        around: async (stage, fn) => {
          spans.push(`open:${stage}`);
          const r = await fn();
          spans.push(`close:${stage}:${r === null ? "null" : "answer"}`);
          return r;
        },
      },
    );
    expect(spans).toEqual([
      "open:fts",
      "close:fts:answer",
      "open:embed",
      "close:embed:null",
      "open:vector",
      "close:vector:answer",
    ]);
    expect(a.fts?.truncated).toBe(true);
  });

  test("concurrent: a wrapper that throws at once still lets every other leg settle first", async () => {
    const events: string[] = [];
    const run = runLegs(
      {},
      {
        a: leg("a", 1, events),
        b: leg("b", 1, events),
      },
      {
        limit: 1,
        order: "concurrent",
        around: ((stage: string, fn: () => Promise<unknown>) => {
          if (stage === "a") throw new Error("span failed");
          return fn();
        }) as StageWrapper,
      },
    ).catch((e: unknown) => {
      events.push("run:rejected");
      throw e;
    });
    await expect(run).rejects.toThrow("span failed");
    expect(events).toEqual(["b:start:2", "b:end", "run:rejected"]);
  });

  test("an already aborted signal is refused before any stage runs", async () => {
    const log: string[] = [];
    const reason = new Error("gone");
    for (const order of ["serial", "concurrent"] as const) {
      await expect(
        runLegs(
          {},
          { a: leg("a", 1, log) },
          { limit: 1, order, signal: AbortSignal.abort(reason) },
        ),
      ).rejects.toBe(reason);
    }
    expect(log).toEqual([]);
  });

  test("serial: an abort mid-run starts no further stage and rejects with the reason", async () => {
    const log: string[] = [];
    const ac = new AbortController();
    const reason = new Error("client left");
    const seen: (AbortSignal | undefined)[] = [];
    const run = runLegs(
      {},
      {
        first: {
          run: async (_c, _t, signal) => {
            seen.push(signal);
            log.push("first");
            ac.abort(reason);
            return { rows: [], side: undefined };
          },
        },
        second: leg("second", 1, log),
      },
      { limit: 1, signal: ac.signal },
    );
    await expect(run).rejects.toBe(reason);
    expect(log).toEqual(["first"]);
    expect(seen).toEqual([ac.signal]);
  });

  test("serial: a stage that fails because of the abort rejects with the abort's reason", async () => {
    const ac = new AbortController();
    const reason = new Error("deadline");
    const run = runLegs(
      {},
      {
        s: {
          step: async (_c, signal) => {
            ac.abort(reason);
            signal?.throwIfAborted();
          },
        },
      },
      { limit: 1, signal: ac.signal },
    );
    await expect(run).rejects.toBe(reason);
  });

  test("concurrent: an abort rejects the run once every started leg settled", async () => {
    const ac = new AbortController();
    const reason = new Error("stop");
    const events: string[] = [];
    let releaseSlow = () => {};
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const run = runLegs(
      {},
      {
        quick: {
          run: async () => {
            // Past this leg's synchronous part, so the slow leg has started too.
            await Promise.resolve();
            ac.abort(reason);
            setTimeout(releaseSlow, 5);
            return { rows: [], side: undefined };
          },
        },
        slow: {
          run: async (_c, _t, signal) => {
            await slowGate;
            events.push(`slow:settled:${signal?.aborted}`);
            return { rows: [], side: undefined };
          },
        },
      },
      { limit: 1, order: "concurrent", signal: ac.signal },
    ).catch((e: unknown) => {
      events.push("run:rejected");
      throw e;
    });
    await expect(run).rejects.toBe(reason);
    expect(events).toEqual(["slow:settled:true", "run:rejected"]);
  });

  test("an abort while a wrapper is still opening its span starts no stage", async () => {
    for (const order of ["serial", "concurrent"] as const) {
      const log: string[] = [];
      const ac = new AbortController();
      const reason = new Error("left early");
      let openSpan = () => {};
      const opened = new Promise<void>((r) => {
        openSpan = r;
      });
      const run = runLegs(
        {},
        { a: leg("a", 1, log) },
        {
          limit: 1,
          order,
          signal: ac.signal,
          around: async (_stage, fn) => {
            await opened;
            return fn();
          },
        },
      );
      ac.abort(reason);
      openSpan();
      await expect(run).rejects.toBe(reason);
      expect(log).toEqual([]);
    }
  });

  test("a signal that never fires changes nothing", async () => {
    const log: string[] = [];
    const a = await runLegs(
      {},
      { a: leg("a", 2, log) },
      { limit: 1, signal: new AbortController().signal },
    );
    expect(a.a).toEqual({ items: [{ id: "r0" }], truncated: true, side: undefined });
  });

  test("a leg's failure rejects the run: a best-effort leg catches its own errors", async () => {
    await expect(
      runLegs({}, { bad: { run: async () => Promise.reject(new Error("boom")) } }, { limit: 1 }),
    ).rejects.toThrow("boom");
  });
});

describe("searchPipeline", () => {
  test("prepare's context and limit reach the legs; nothing runs before prepare resolves", async () => {
    const log: string[] = [];
    const search = searchPipeline({
      prepare: async (q: string) => {
        log.push(`prepare:${q}`);
        return { ctx: { q }, limit: 2 };
      },
      legs: { only: leg("only", 3, log) },
      finish: async (_ctx, legs) => ({ hits: legs.only?.items ?? [] }),
    });
    const r = await search("x");
    expect(log[0]).toBe("prepare:x");
    expect(log[1]).toBe("only:start:3");
    expect(r.hits).toHaveLength(2);
  });

  test("finish sees the context, every leg's cut and its side, and owns the answer's key order", async () => {
    const log: string[] = [];
    const search = searchPipeline({
      prepare: async (q: string) => ({ ctx: { q, extra: "ctx" }, limit: 1 }),
      legs: { fts: leg("fts", 2, log, { tag: "all" }), trgm: leg("trgm", 1, log) },
      order: "concurrent",
      finish: async (ctx, legs) => ({
        trgm: legs.trgm?.items ?? [],
        fts: legs.fts?.items ?? [],
        truncated: { fts: legs.fts?.truncated ?? false, trgm: legs.trgm?.truncated ?? false },
        mode: legs.fts?.side?.tag,
        from: ctx.extra,
      }),
    });
    const r = await search("q");
    expect(Object.keys(r)).toEqual(["trgm", "fts", "truncated", "mode", "from"]);
    expect(r.truncated).toEqual({ fts: true, trgm: false });
    expect(r.mode).toBe("all");
    expect(r.from).toBe("ctx");
  });

  test("around wraps the legs; a call's signal reaches prepare, the legs and finish", async () => {
    const spans: string[] = [];
    const ac = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const search = searchPipeline({
      prepare: async (q: string, signal?: AbortSignal) => {
        signals.push(signal);
        return { ctx: { q }, limit: 1 };
      },
      legs: {
        only: {
          run: async (_c: { q: string }, _t: number, signal?: AbortSignal) => {
            signals.push(signal);
            return { rows: rows(1), side: undefined };
          },
        },
      },
      around: async (stage, fn) => {
        spans.push(stage);
        return fn();
      },
      finish: async (_ctx, legs, signal) => {
        signals.push(signal);
        return legs.only?.items.length;
      },
    });
    expect(await search("q", { signal: ac.signal })).toBe(1);
    expect(spans).toEqual(["only"]);
    expect(signals).toEqual([ac.signal, ac.signal, ac.signal]);
    // Without a call signal, nothing is passed and nothing changes.
    expect(await search("q")).toBe(1);
    expect(signals.slice(3)).toEqual([undefined, undefined, undefined]);
  });

  test("an aborted call is refused before prepare", async () => {
    let prepared = false;
    const search = searchPipeline({
      prepare: async (q: string) => {
        prepared = true;
        return { ctx: { q }, limit: 1 };
      },
      legs: {},
      finish: async () => "done",
    });
    const reason = new Error("aborted");
    await expect(search("q", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(prepared).toBe(false);
  });

  test("a pipeline built once keeps each call's step result in that call's ctx", async () => {
    // The first call's step writes, then waits until the second call's step
    // has written too: a value kept outside the ctx would reach the first
    // call's finish as the second call's.
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    type Ctx = { q: string; counted: string | null };
    const search = searchPipeline({
      prepare: async (q: string) => ({ ctx: { q, counted: null } as Ctx, limit: 1 }),
      legs: {
        count: {
          step: async (ctx: Ctx) => {
            ctx.counted = `count:${ctx.q}`;
            if (ctx.q === "first") await firstGate;
            else releaseFirst();
          },
        },
      },
      finish: async (ctx) => ({ q: ctx.q, counted: ctx.counted }),
    });
    const [a, b] = await Promise.all([search("first"), search("second")]);
    expect(a).toEqual({ q: "first", counted: "count:first" });
    expect(b).toEqual({ q: "second", counted: "count:second" });
  });
});
