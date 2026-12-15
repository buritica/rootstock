import { describe, expect, test } from "bun:test";
import type { Row } from "../db/transactor.ts";
import { saysIncomplete } from "./by-document.ts";
import { sql, vectorCutLeg, vectorRanked, withFallback } from "./index.ts";
import type { LegStrategy } from "./run-legs.ts";
import type { StatementRunner } from "./vector-cut.ts";

type Params = NonNullable<Parameters<StatementRunner["unsafe"]>[1]>;

type Ctx = {
  vec: readonly number[] | null;
  sent: { text: string; params: Params; tx: boolean }[];
};

function runner(ctx: Ctx, tx: boolean, rows: Row[]): StatementRunner {
  return {
    unsafe: async <T>(text: string, params: Params = []) => {
      ctx.sent.push({ text, params, tx });
      return (text.startsWith("SELECT set_config") ? [] : rows) as T[];
    },
  };
}

type IdRow = { id: number };

const leg = (
  rows: IdRow[],
  settings?: Parameters<typeof vectorCutLeg<Ctx, IdRow>>[0]["settings"],
  withTx = true,
) =>
  vectorCutLeg<Ctx, IdRow>({
    vector: (ctx) => ctx.vec,
    statement: (_ctx, take, vector) =>
      vectorRanked({
        select: sql`d.id`,
        from: sql`docs d`,
        column: sql`d.v`,
        vector,
        cast: "vector",
        score: "distance",
        limit: take,
      }),
    db: (ctx) => runner(ctx, false, rows),
    ...(settings ? { settings } : {}),
    ...(withTx
      ? {
          transaction:
            (ctx: Ctx) =>
            <T>(fn: (tx: StatementRunner) => Promise<T>) =>
              fn(runner(ctx, true, rows)),
        }
      : {}),
  });

describe("vectorCutLeg", () => {
  test("no vector: the leg does not run", async () => {
    const ctx: Ctx = { vec: null, sent: [] };
    expect(await leg([{ id: 1 }]).run(ctx, 5)).toBeNull();
    expect(ctx.sent).toEqual([]);
  });

  test("no settings: one plain statement, take as the limit, facts as the side", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    const answer = await leg([{ id: 1 }, { id: 2 }]).run(ctx, 5);
    expect(answer?.side).toEqual({ asked: 5, returned: 2, settings: null });
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]?.tx).toBe(false);
    expect(ctx.sent[0]?.params.at(-1)).toBe(5);
  });

  test("settings: each named one as SET LOCAL text, then the statement, in one transaction", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    const answer = await leg([{ id: 1 }], (_c, take) => ({
      efSearch: take + 10,
      iterative: "strict_order",
    })).run(ctx, 30);
    expect(ctx.sent.map((s) => s.tx)).toEqual([true, true, true]);
    expect(ctx.sent[0]?.params).toEqual(["hnsw.ef_search", "40"]);
    expect(ctx.sent[1]?.params).toEqual(["hnsw.iterative_scan", "strict_order"]);
    expect(ctx.sent[0]?.text).toContain(", true)");
    expect(answer?.side).toEqual({
      asked: 30,
      returned: 1,
      settings: { efSearch: 40, iterative: "strict_order" },
    });
  });

  test("an empty settings object sends nothing extra and needs no transaction", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    await leg([], () => ({}), false).run(ctx, 3);
    expect(ctx.sent).toHaveLength(1);
  });

  test("settings naming nothing (empty, or all undefined) report null", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    expect((await leg([], () => ({}), false).run(ctx, 3))?.side.settings).toBeNull();
    const undef = leg([], () => ({ efSearch: undefined }), false);
    expect((await undef.run(ctx, 3))?.side.settings).toBeNull();
    expect(ctx.sent.every((s) => !s.text.startsWith("SELECT set_config"))).toBe(true);
  });

  test("side.settings is a copy of the defined known keys only", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    const given = { efSearch: 50, iterative: undefined, extra: "x" };
    const side = (await leg([], () => given).run(ctx, 3))?.side;
    expect(side?.settings).toEqual({ efSearch: 50 });
    expect(Object.keys(side?.settings ?? {})).toEqual(["efSearch"]);
    expect(side?.settings).not.toBe(given);
  });

  test("an already aborted signal sends nothing", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    const signal = AbortSignal.abort(new Error("gone"));
    await expect(leg([{ id: 1 }], () => ({ efSearch: 40 })).run(ctx, 3, signal)).rejects.toThrow(
      "gone",
    );
    await expect(leg([{ id: 1 }]).run(ctx, 3, signal)).rejects.toThrow("gone");
    expect(ctx.sent).toEqual([]);
  });

  test("a mapper-less leg must keep the default side type", () => {
    // @ts-expect-error a Side other than VectorCutSide needs a side mapper
    vectorCutLeg<Ctx, IdRow, { count: number }>({
      vector: (ctx) => ctx.vec,
      statement: () => sql`SELECT 1`,
      db: (ctx) => runner(ctx, false, []),
    });
  });

  test("settings without a transaction, or out of range, are refused before anything is sent", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    await expect(leg([], () => ({ efSearch: 40 }), false).run(ctx, 3)).rejects.toThrow(
      "need a transaction",
    );
    await expect(leg([], () => ({ efSearch: 1001 })).run(ctx, 3)).rejects.toThrow("efSearch");
    await expect(leg([], () => ({ maxScanTuples: 0 })).run(ctx, 3)).rejects.toThrow(
      "maxScanTuples",
    );
    await expect(leg([], () => ({ maxScanTuples: 3e9 })).run(ctx, 3)).rejects.toThrow(
      "maxScanTuples",
    );
    await expect(leg([], () => ({ maxScanTuples: 1.5 })).run(ctx, 3)).rejects.toThrow(
      "maxScanTuples",
    );
    await expect(leg([], () => ({ efSearch: 40.5 })).run(ctx, 3)).rejects.toThrow("efSearch");
    // @ts-expect-error a bad value from untyped config: the type rejects it, the check must too
    await expect(leg([], () => ({ iterative: "on" })).run(ctx, 3)).rejects.toThrow("iterative");
    expect(ctx.sent).toEqual([]);
  });

  test("a ready literal is sent as given; a side mapper sees rows and facts", async () => {
    const ctx: Ctx = { vec: null, sent: [] };
    const l = vectorCutLeg<Ctx, { n: number }, { count: number }>({
      vector: () => "[1,0]",
      statement: (_c, take, vector) => sql`SELECT ${vector}::vector LIMIT ${take}`,
      db: (c) => runner(c, false, [{ n: 7 }]),
      side: (rows, facts) => ({ count: (rows[0]?.n ?? 0) + facts.returned }),
    });
    const answer = await l.run(ctx, 2);
    expect(ctx.sent[0]?.params).toContain("[1,0]");
    expect(answer?.side).toEqual({ count: 8 });
  });
});

describe("withFallback", () => {
  /** The stub legs ignore their ctx. */
  type NoCtx = Record<string, never>;
  const fixed = <S>(
    rows: string[],
    side: S,
    calls: string[],
    name: string,
  ): LegStrategy<NoCtx, string, S> => ({
    run: async (_ctx, take) => {
      calls.push(`${name}:${take}`);
      return { rows, side };
    },
  });

  test("by default falls back only when the side says incomplete", async () => {
    const calls: string[] = [];
    const quiet = withFallback(fixed(["a"], { incomplete: false }, calls, "fast"), {
      fallback: fixed(["x"], 1, calls, "exact"),
    });
    expect(await quiet.run({}, 3)).toEqual({
      rows: ["a"],
      side: { inner: { incomplete: false }, fellBack: false, doubted: false, incomplete: false },
    });
    const short = withFallback(fixed(["a"], { incomplete: true }, calls, "fast"), {
      fallback: fixed(["x", "y"], 1, calls, "exact"),
    });
    expect(await short.run({}, 3)).toEqual({
      rows: ["x", "y"],
      side: {
        inner: { incomplete: true },
        fellBack: true,
        doubted: true,
        incomplete: false,
        fallback: 1,
      },
    });
    expect(calls).toEqual(["fast:3", "fast:3", "exact:3"]);
  });

  test("an app's own rule decides, and sees the first answer and take", async () => {
    const calls: string[] = [];
    const l = withFallback(fixed(["a"], null, calls, "fast"), {
      fallback: fixed(["x"], null, calls, "exact"),
      when: async (_ctx, answer, take) => answer.rows.length < take,
    });
    expect((await l.run({}, 1))?.side.fellBack).toBe(false);
    expect((await l.run({}, 2))?.side.fellBack).toBe(true);
  });

  test("with vectorCutLeg the app names `when`: a short HNSW answer falls back", async () => {
    const ctx: Ctx = { vec: [1, 0], sent: [] };
    const exact = leg([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const l = withFallback(leg([{ id: 1 }]), {
      fallback: exact,
      when: (_c, a, take) => a.side.returned < take,
    });
    const answer = await l.run(ctx, 3);
    expect(answer?.rows).toHaveLength(3);
    expect(answer?.side.fellBack).toBe(true);
    expect(answer?.side.inner).toEqual({ asked: 3, returned: 1, settings: null });
    // @ts-expect-error VectorCutSide never says incomplete: the default `when` would never fall back
    withFallback(leg([{ id: 1 }]), { fallback: exact });
  });

  test("an absent first leg stays absent; an absent fallback keeps the first answer", async () => {
    const none: LegStrategy<NoCtx, string, null> = { run: async () => null };
    const calls: string[] = [];
    expect(
      await withFallback(none, {
        fallback: fixed(["x"], null, calls, "exact"),
        when: () => true,
      }).run({}, 2),
    ).toBeNull();
    const l = withFallback(fixed(["a"], { incomplete: true }, calls, "fast"), { fallback: none });
    expect(await l.run({}, 2)).toEqual({
      rows: ["a"],
      side: { inner: { incomplete: true }, fellBack: false, doubted: true, incomplete: true },
    });
  });

  test("a doubted first answer with no fallback says so, and saysIncomplete reads it", async () => {
    const none: LegStrategy<NoCtx, string, null> = { run: async () => null };
    const l = withFallback(fixed(["a"], null, [], "fast"), { fallback: none, when: () => true });
    const answer = await l.run({}, 2);
    expect(answer?.side).toEqual({ inner: null, fellBack: false, doubted: true, incomplete: true });
    expect(saysIncomplete(answer?.side)).toBe(true);
  });

  test("`when` saying no: not doubted; incomplete only when the inner side says so", async () => {
    const calls: string[] = [];
    const plain = withFallback(fixed(["a"], null, calls, "fast"), {
      fallback: fixed(["x"], null, calls, "exact"),
      when: () => false,
    });
    expect((await plain.run({}, 2))?.side).toEqual({
      inner: null,
      fellBack: false,
      doubted: false,
      incomplete: false,
    });
    const inner = withFallback(fixed(["a"], { incomplete: true }, calls, "fast"), {
      fallback: fixed(["x"], null, calls, "exact"),
      when: () => false,
    });
    const side = (await inner.run({}, 2))?.side;
    expect(side?.doubted).toBe(false);
    expect(side?.incomplete).toBe(true);
    expect(calls).toEqual(["fast:2", "fast:2"]);
  });

  test("after falling back, incomplete is the fallback side's own say", async () => {
    const calls: string[] = [];
    const l = withFallback(fixed(["a"], null, calls, "fast"), {
      fallback: fixed(["x"], { incomplete: true }, calls, "exact"),
      when: () => true,
    });
    expect((await l.run({}, 2))?.side).toEqual({
      inner: null,
      fellBack: true,
      doubted: true,
      incomplete: true,
      fallback: { incomplete: true },
    });
  });

  test("a withFallback around a withFallback gets the default `when`", async () => {
    const calls: string[] = [];
    const none: LegStrategy<NoCtx, string, null> = { run: async () => null };
    const innerFb = withFallback(fixed(["a"], null, calls, "fast"), {
      fallback: none,
      when: () => true,
    });
    const outer = withFallback(innerFb, { fallback: fixed(["x"], null, calls, "exact") });
    expect((await outer.run({}, 2))?.side.fellBack).toBe(true);
  });
});
