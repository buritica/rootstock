import { describe, expect, test } from "bun:test";
import { fuseByDocument, perDocument } from "./by-document.ts";
import type { LegStrategy } from "./run-legs.ts";
import { runLegs } from "./run-legs.ts";

interface Row {
  readonly doc: string;
  readonly chunk: number;
}
const r = (doc: string, chunk = 0): Row => ({ doc, chunk });
const doc = (row: Row) => row.doc;
const chunkId = (row: Row) => `${row.doc}#${row.chunk}`;
const label = (rows: readonly Row[]) => rows.map((x) => `${x.doc}${x.chunk}`);

function fixedLeg(
  rows: readonly Row[],
  side = "s",
): LegStrategy<object, Row, string> & { asked: number[] } {
  const asked: number[] = [];
  return {
    asked,
    async run(_ctx, take) {
      asked.push(take);
      return { rows: rows.slice(0, take), side };
    },
  };
}

describe("perDocument", () => {
  test("keeps the first row of each document, in the leg's order, up to take", async () => {
    const leg = fixedLeg([r("a", 0), r("a", 1), r("b", 0), r("a", 2), r("c", 0), r("d", 0)]);
    const out = await perDocument(leg, { doc }).run({}, 3);
    expect(label(out?.rows ?? [])).toEqual(["a0", "b0", "c0"]);
    expect(leg.asked).toEqual([12]);
    expect(out?.side).toEqual({ inner: "s", incomplete: false, asked: 12, returned: 6 });
  });

  test("perDocument 2 keeps two rows per document", async () => {
    const leg = fixedLeg([r("a", 0), r("a", 1), r("a", 2), r("b", 0)]);
    const out = await perDocument(leg, { doc, perDocument: 2 }).run({}, 10);
    expect(label(out?.rows ?? [])).toEqual(["a0", "a1", "b0"]);
  });

  test("says incomplete when the over-fetch was full and fewer than take documents survived", async () => {
    const leg = fixedLeg([r("a", 0), r("a", 1), r("a", 2), r("a", 3), r("b", 0)]);
    const out = await perDocument(leg, { doc, fetch: (t) => t * 2 }).run({}, 2);
    expect(leg.asked).toEqual([4]);
    expect(label(out?.rows ?? [])).toEqual(["a0"]);
    expect(out?.side.incomplete).toBe(true);
  });

  test("a short leg is complete, and a null leg stays absent", async () => {
    const short = await perDocument(fixedLeg([r("a"), r("a", 1)]), { doc }).run({}, 3);
    expect(short?.side.incomplete).toBe(false);
    const absent: LegStrategy<object, Row, string> = { run: async () => null };
    expect(await perDocument(absent, { doc }).run({}, 3)).toBeNull();
  });

  test("cap tells incomplete about a leg's own ceiling, at any limit", async () => {
    const oneDoc = Array.from({ length: 60 }, (_, i) => r("a", i));
    const hnsw: LegStrategy<object, Row, string> = {
      run: async (_ctx, take) => ({ rows: oneDoc.slice(0, Math.min(take, 40)), side: "s" }),
    };
    const blind = await perDocument(hnsw, { doc }).run({}, 11);
    expect(blind?.side).toEqual({ inner: "s", incomplete: false, asked: 44, returned: 40 });
    for (const take of [11, 41, 101]) {
      const told = await perDocument(hnsw, { doc, cap: 40 }).run({}, take);
      expect(told?.side).toEqual({ inner: "s", incomplete: true, asked: 40, returned: 40 });
    }
    expect(() => perDocument(hnsw, { doc, cap: 0 })).toThrow(/cap must be/);
  });

  test("a wrapped leg that says it is incomplete is believed", async () => {
    const leg = (incomplete: boolean): LegStrategy<object, Row, { incomplete: boolean }> => ({
      run: async () => ({ rows: [r("a"), r("b")], side: { incomplete } }),
    });
    expect((await perDocument(leg(true), { doc }).run({}, 3))?.side.incomplete).toBe(true);
    expect((await perDocument(leg(false), { doc }).run({}, 3))?.side.incomplete).toBe(false);
    expect((await perDocument(leg(true), { doc }).run({}, 2))?.side.incomplete).toBe(false);
  });

  test("a row without its document is refused, not folded into one document", async () => {
    const noDoc = (_row: Row) => undefined as never;
    const leg: LegStrategy<object, Row, string> = {
      run: async () => ({ rows: [r("a"), r("b")], side: "s" }),
    };
    await expect(perDocument(leg, { doc: noDoc }).run({}, 2)).rejects.toThrow(/doc returned/);
    expect(() => fuseByDocument({ lex: [r("a")] }, { doc: noDoc })).toThrow(/doc returned/);
  });

  test("a chunk repeated inside one list does not use up a slot", () => {
    const lists = { lex: [r("a", 1), r("a", 1), r("a", 2)] };
    const [a] = fuseByDocument(lists, { doc, perDocument: 2, row: chunkId });
    expect(label(a?.rows ?? [])).toEqual(["a1", "a2"]);
  });

  test("hands the ctx and the signal to the wrapped leg", async () => {
    const seen: unknown[] = [];
    const leg: LegStrategy<object, Row, string> = {
      run: async (ctx, _take, signal) => {
        seen.push(ctx, signal);
        return null;
      },
    };
    const ctx = { query: "q" };
    const { signal } = new AbortController();
    await perDocument(leg, { doc }).run(ctx, 1, signal);
    expect(seen[0]).toBe(ctx);
    expect(seen[1]).toBe(signal);
  });

  test("under runLegs, truncated counts documents", async () => {
    const leg = perDocument(fixedLeg([r("a"), r("a", 1), r("b"), r("b", 1), r("c")]), { doc });
    const legs = await runLegs({}, { lex: leg }, { limit: 2 });
    expect(label(legs.lex?.items ?? [])).toEqual(["a0", "b0"]);
    expect(legs.lex?.truncated).toBe(true);
  });

  test("refuses a bad perDocument or fetch", async () => {
    expect(() => perDocument(fixedLeg([]), { doc, perDocument: 0 })).toThrow(/perDocument/);
    await expect(perDocument(fixedLeg([]), { doc, fetch: () => 1 }).run({}, 3)).rejects.toThrow(
      /fetch/,
    );
  });
});

describe("fuseByDocument", () => {
  test("ranks count documents, not rows", () => {
    // In `lex`, b is the second document even though a has three chunks above it.
    const fused = fuseByDocument(
      { lex: [r("a", 0), r("a", 1), r("a", 2), r("b", 0)], vec: [r("b", 3), r("c", 0)] },
      { doc },
    );
    const b = fused.find((f) => f.doc === "b");
    expect(b?.ranks).toEqual({ lex: 2, vec: 1 });
    expect(b?.score).toBeCloseTo(1 / 62 + 1 / 61, 12);
    expect(fused.map((f) => f.doc)).toEqual(["b", "a", "c"]);
  });

  test("keeps the best rows per document: lowest rank, then list order, then place", () => {
    const fused = fuseByDocument(
      { lex: [r("x", 0), r("a", 5), r("a", 6)], vec: [r("a", 1), r("x", 9)] },
      { doc, perDocument: 2, row: chunkId },
    );
    const a = fused.find((f) => f.doc === "a");
    // a is rank 2 in lex (chunks 5 and 6) and rank 1 in vec (chunk 1).
    expect(label(a?.rows ?? [])).toEqual(["a1", "a5"]);
    const x = fused.find((f) => f.doc === "x");
    expect(label(x?.rows ?? [])).toEqual(["x0", "x9"]);
  });

  test("a chunk two lists both found is kept once and leaves room for the next", () => {
    const lists = { lex: [r("a", 1)], vec: [r("a", 1), r("a", 2), r("a", 3)] };
    const [a] = fuseByDocument(lists, { doc, perDocument: 2, row: chunkId });
    expect(label(a?.rows ?? [])).toEqual(["a1", "a2"]);
    expect(() => fuseByDocument(lists, { doc, perDocument: 2 })).toThrow(/needs `row`/);
  });

  test("a leg that did not run adds nothing, and its weight may stay set", () => {
    const fused = fuseByDocument(
      { lex: [r("a")], vec: undefined },
      { doc, weights: { lex: 1, vec: 2 } },
    );
    expect(fused).toEqual([{ doc: "a", score: 1 / 61, ranks: { lex: 1 }, rows: [r("a")] }]);
  });

  test("equal scores go to the better single rank before first appearance", () => {
    // a: 2 / 2 from rank 2 of lex. b: 1 / 1 from rank 1 of vec.
    const fused = fuseByDocument(
      { lex: [r("x"), r("a")], vec: [r("b")] },
      { doc, k: 0, weights: { lex: 2 } },
    );
    expect(fused.map((f) => [f.doc, f.score])).toEqual([
      ["x", 2],
      ["b", 1],
      ["a", 1],
    ]);
  });

  test("weights scale each list, and full ties go to the first to appear", () => {
    const fused = fuseByDocument({ lex: [r("a")], vec: [r("b")] }, { doc, weights: { vec: 2 } });
    expect(fused.map((f) => f.doc)).toEqual(["b", "a"]);
    const tie = fuseByDocument({ lex: [r("a")], vec: [r("b")] }, { doc });
    expect(tie.map((f) => f.doc)).toEqual(["a", "b"]);
  });

  test("limit cuts the fused list; empty lists fuse to nothing", () => {
    expect(
      fuseByDocument({ lex: [r("a"), r("b"), r("c")] }, { doc, limit: 2 }).map((f) => f.doc),
    ).toEqual(["a", "b"]);
    expect(fuseByDocument({ lex: [], vec: [] }, { doc })).toEqual([]);
  });

  test("refuses bad options", () => {
    expect(() => fuseByDocument({ lex: [] }, { doc, k: -1 })).toThrow(/k must be/);
    expect(() => fuseByDocument({ lex: [] }, { doc, perDocument: 0 })).toThrow(/perDocument/);
    expect(() => fuseByDocument({ lex: [] }, { doc, limit: 1.5 })).toThrow(/limit/);
    expect(() => fuseByDocument({ lex: [] }, { doc, weights: { vec: 1 } as object })).toThrow(
      /no list/,
    );
    expect(() => fuseByDocument({ "2": [r("a")], "1": [r("b")] }, { doc })).toThrow(/integer/);
    expect(() => fuseByDocument({ lex: [r("a")] }, { doc, weights: { lex: -1 } })).toThrow(
      /weight for "lex"/,
    );
  });
});
