import { describe, expect, test } from "bun:test";
import { type LegAnswer, type LegStrategy, runLegs, searchPipeline } from "./run-legs.ts";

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
