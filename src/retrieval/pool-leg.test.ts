import { describe, expect, test } from "bun:test";
import { entityPoolLeg, ident, type PoolLimits, type PoolLink, pooledLinks, sql } from "./index.ts";
import { runLegs } from "./run-legs.ts";

type Doc = { readonly id: string; readonly text?: string };
type Ctx = { readonly q: string };
const ctx: Ctx = { q: "saw" };

interface Fake {
  readonly pages?: readonly string[];
  readonly links?: readonly PoolLink[];
  /** Documents that match, ranked. */
  readonly matching?: readonly string[];
  readonly unmatched?: boolean;
  readonly limits?: PoolLimits;
}

function legOf(f: Fake) {
  const calls: Record<string, unknown[]> = { pages: [], links: [], score: [], unmatched: [] };
  const leg = entityPoolLeg<Ctx, Doc>({
    pages: async (_c, take) => {
      calls.pages?.push(take);
      return f.pages ?? [];
    },
    links: async (_c, pageIds, perPage) => {
      calls.links?.push([...pageIds], perPage);
      return f.links ?? [];
    },
    score: async (_c, ids, take) => {
      calls.score?.push([...ids], take);
      return (f.matching ?? []).slice(0, take).map((id) => ({ id, text: `t-${id}` }));
    },
    ...(f.unmatched === false
      ? {}
      : {
          unmatched: async (_c: Ctx, ids: readonly string[]) => {
            calls.unmatched?.push([...ids]);
            return ids.map((id) => ({ id }));
          },
        }),
    docId: (d) => d.id,
    ...(f.limits ? { limits: f.limits } : {}),
  });
  return { leg, calls };
}
const link = (pageId: string, docId: string): PoolLink => ({ pageId, docId });
const ids = (r: { rows: readonly Doc[] } | null) => r?.rows.map((d) => d.id);

describe("entityPoolLeg", () => {
  test("matching documents first, then the rest in page-rank then link order", async () => {
    const { leg, calls } = legOf({
      pages: ["p1", "p2"],
      // Links of the second page arrive first: page rank decides, not arrival.
      links: [link("p2", "d"), link("p2", "a"), link("p1", "b"), link("p1", "a"), link("p1", "c")],
      matching: ["d", "a"],
    });
    const r = await leg.run(ctx, 10);
    expect(r?.rows).toEqual([
      { id: "d", text: "t-d", pooledFrom: ["p2"] },
      { id: "a", text: "t-a", pooledFrom: ["p1", "p2"] },
      { id: "b", pooledFrom: ["p1"] },
      { id: "c", pooledFrom: ["p1"] },
    ]);
    expect(r?.side).toEqual({ pages: 2, pooled: 4, matched: 2 });
    expect(calls).toEqual({
      pages: [3],
      links: [["p1", "p2"], 30],
      score: [["b", "a", "c", "d"], 10],
      unmatched: [["b", "c"]],
    });
  });

  test("a document linked twice by one page is pooled once and names the page once", async () => {
    const { leg } = legOf({ pages: ["p1"], links: [link("p1", "a"), link("p1", "a")] });
    expect((await leg.run(ctx, 5))?.rows).toEqual([{ id: "a", pooledFrom: ["p1"] }]);
  });

  test("pages, perPage and pool cap whatever the dependencies answer", async () => {
    const links = ["p1", "p2", "p3"].flatMap((p) => [1, 2, 3].map((i) => link(p, `${p}-${i}`)));
    const { leg, calls } = legOf({
      pages: ["p1", "p2", "p3"],
      links,
      limits: { pages: 2, perPage: 2, pool: 3 },
    });
    expect(ids(await leg.run(ctx, 10))).toEqual(["p1-1", "p1-2", "p2-1"]);
    expect(calls.pages).toEqual([2]);
    expect(calls.links).toEqual([["p1", "p2"], 2]);
  });

  test("a document past the pool cap still lists every page for the ones kept", async () => {
    const { leg } = legOf({
      pages: ["p1", "p2"],
      links: [link("p1", "a"), link("p2", "b"), link("p2", "a")],
      limits: { pool: 1 },
    });
    expect((await leg.run(ctx, 10))?.rows).toEqual([{ id: "a", pooledFrom: ["p1", "p2"] }]);
  });

  test("take cuts the rows; a full score list asks for no unmatched rows", async () => {
    const links = ["a", "b", "c"].map((d) => link("p1", d));
    const full = legOf({ pages: ["p1"], links, matching: ["c", "b", "a"] });
    expect(ids(await full.leg.run(ctx, 2))).toEqual(["c", "b"]);
    expect(full.calls.unmatched).toEqual([]);
    const part = legOf({ pages: ["p1"], links, matching: ["c"] });
    expect(ids(await part.leg.run(ctx, 2))).toEqual(["c", "a"]);
    const cut = await runLegs(ctx, { pool: part.leg }, { limit: 2 });
    expect(cut.pool?.items.map((d) => d.id)).toEqual(["c", "a"]);
    expect(cut.pool?.truncated).toBe(true);
  });

  test("without `unmatched` the documents score left out are dropped", async () => {
    const { leg } = legOf({
      pages: ["p1"],
      links: [link("p1", "a"), link("p1", "b")],
      matching: ["b"],
      unmatched: false,
    });
    const r = await leg.run(ctx, 5);
    expect(ids(r)).toEqual(["b"]);
    expect(r?.side).toEqual({ pages: 1, pooled: 2, matched: 1 });
  });

  test("a row that was not pooled, or came back twice, is never served", async () => {
    const { leg } = legOf({
      pages: ["p1"],
      links: [link("p1", "a"), link("other", "z")],
      matching: ["a", "a", "stray"],
    });
    const r = await leg.run(ctx, 5);
    expect(ids(r)).toEqual(["a"]);
    expect(r?.side.matched).toBe(1);
  });

  test("no page: the leg ran and found nothing; no page linked: nothing is scored", async () => {
    const none = legOf({});
    expect(await none.leg.run(ctx, 5)).toEqual({
      rows: [],
      side: { pages: 0, pooled: 0, matched: 0 },
    });
    expect(none.calls.links).toEqual([]);
    const bare = legOf({ pages: ["p1"] });
    expect(await bare.leg.run(ctx, 5)).toEqual({
      rows: [],
      side: { pages: 1, pooled: 0, matched: 0 },
    });
    expect(bare.calls.score).toEqual([]);
  });

  test("a bad limit is refused when the leg is built", () => {
    for (const limits of [{ pages: 0 }, { perPage: 1.5 }, { pool: -1 }, { pool: Number.NaN }]) {
      expect(() => legOf({ limits })).toThrow(/must be a positive integer/);
    }
  });
});

test("an abort stops the leg before its next read, and every read gets the signal", async () => {
  const order = ["pages", "links", "score", "unmatched"];
  for (const [i, stopAt] of order.entries()) {
    const stop = new AbortController();
    const ran: string[] = [];
    const read = <T>(name: string, rows: T, signal?: AbortSignal) => {
      expect(signal).toBe(stop.signal);
      ran.push(name);
      if (name === stopAt) stop.abort(new Error("gone"));
      return Promise.resolve(rows);
    };
    const leg = entityPoolLeg<Ctx, Doc>({
      pages: (_c, _n, signal) => read("pages", ["p1"], signal),
      links: (_c, _p, _n, signal) => read("links", [link("p1", "a")], signal),
      score: (_c, _d, _n, signal) => read<Doc[]>("score", [], signal),
      unmatched: (_c, _d, signal) => read<Doc[]>("unmatched", [{ id: "a" }], signal),
      docId: (d) => d.id,
    });
    await expect(runLegs(ctx, { leg }, { limit: 5, signal: stop.signal })).rejects.toThrow("gone");
    expect(ran).toEqual(order.slice(0, i + 1));
  }
});

describe("pooledLinks", () => {
  const arm = {
    table: ident("app.mentions"),
    pageColumn: ident("page_id"),
    docColumn: ident("doc_id"),
    orderBy: sql`seen_at DESC`,
  };

  test("one arm per table, values bound, identifiers quoted", () => {
    const f = pooledLinks({
      links: [arm, { ...arm, table: ident("app.tags"), where: sql`weight > ${5}` }],
      pageIds: ["p'1", "p2"],
      perPage: 7,
    });
    expect(f.text.match(/UNION ALL/g)).toHaveLength(1);
    expect(f.text).toContain('"app"."mentions"');
    expect(f.text).not.toContain("p'1");
    expect(f.params).toContain(JSON.stringify(["p'1", "p2"]));
    expect(f.params).toContain(5);
    expect(f.params).toContain(7);
  });

  test("refuses no tables, a bad cap and a bad key type", () => {
    const ok = { links: [arm], pageIds: ["p"], perPage: 1 };
    expect(() => pooledLinks({ ...ok, links: [] })).toThrow(/at least one link/);
    expect(() => pooledLinks({ ...ok, perPage: 0 })).toThrow(/positive integer/);
    expect(() => pooledLinks({ ...ok, keyType: "uuid; drop" })).toThrow(/keyType/);
  });
});
