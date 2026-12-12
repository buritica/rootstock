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
const label = (rows: readonly Row[]) => rows.map((x) => `${x.doc}${x.chunk}`);

function fixedLeg(
  rows: readonly Row[],
  side = "s",
): LegStrategy<unknown, Row, string> & { asked: number[] } {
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
    expect(out?.side).toEqual({ inner: "s", incomplete: false });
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
    const absent: LegStrategy<unknown, Row, string> = { run: async () => null };
    expect(await perDocument(absent, { doc }).run({}, 3)).toBeNull();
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
      { doc, perDocument: 2 },
    );
    const a = fused.find((f) => f.doc === "a");
    // a is rank 2 in lex (chunks 5 and 6) and rank 1 in vec (chunk 1).
    expect(label(a?.rows ?? [])).toEqual(["a1", "a5"]);
    const x = fused.find((f) => f.doc === "x");
    expect(label(x?.rows ?? [])).toEqual(["x0", "x9"]);
  });

  test("weights scale each list, and ties break by best rank then first appearance", () => {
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
    expect(() => fuseByDocument({ lex: [] }, { doc, k: -1 })).toThrow(/k/);
    expect(() => fuseByDocument({ lex: [] }, { doc, perDocument: 0 })).toThrow(/perDocument/);
    expect(() => fuseByDocument({ lex: [] }, { doc, limit: 1.5 })).toThrow(/limit/);
    expect(() => fuseByDocument({ lex: [] }, { doc, weights: { vec: 1 } })).toThrow(/no list/);
    expect(() => fuseByDocument({ lex: [r("a")] }, { doc, weights: { lex: -1 } })).toThrow(
      /weight/,
    );
  });
});
