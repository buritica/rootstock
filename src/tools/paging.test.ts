import { describe, expect, test } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Sql } from "../db/index.ts";
import { defineVocabulary, graphSpec, type Hit } from "../graph/index.ts";
import { sql, trusted } from "../retrieval/index.ts";
import type { ToolAnswer } from "./conformance.ts";
import { runConformance } from "./conformance.ts";
import {
  checkEnvelope,
  DESCRIPTIONS,
  dateRangeFilter,
  GUIDANCE_MAX_BYTES,
  type JsonObject,
  PAGING_NOTE,
  type PackDeps,
  type PackOptions,
  registerGraphTools,
  type SearchFilter,
  type SearchStrategies,
  searchTool,
  surfaceFilter,
} from "./index.ts";
import { pageWindow, pagingGuidance } from "./paging.ts";

// The paged search against a fake Sql; what its SQL answers is search.pg.ts's.

const spec = graphSpec({
  schema: "t",
  vocabulary: defineVocabulary({ kinds: [], edges: [], surfaces: ["notes"] }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
});
const row = (id: string) => ({ entity_id: id, kind: "artifact", slug: id, name: id, score: 1 });
/** Every lexical leg answers `names`; the listing too; a count answers `n`. */
function fakeSql(names: readonly string[], n = 0): { sql: Sql; texts: string[] } {
  const texts: string[] = [];
  const unsafe = async <T>(text: string, params: readonly unknown[] = []) => {
    texts.push(text);
    if (text.includes("count(*)")) return [{ n, chunks: 0, embedded: 0 }] as T[];
    if (text.includes('"surface_refs"') && !text.includes('"entities"')) return [] as T[];
    return names.slice(0, Number(params.at(-1))).map(row) as T[];
  };
  return { sql: Object.assign(async () => [], { unsafe }), texts };
}
const depsWith = (names: readonly string[], over: Partial<PackDeps> = {}, n = 0): PackDeps => ({
  sql: fakeSql(names, n).sql,
  spec,
  embedder: null,
  limits: { searchMax: 10, bodyMaxChars: 100, neighborhoodMaxNodes: 10, historyMax: 10 },
  paging: { maxDepth: 10 },
  ...over,
});
const letters = [..."abcdefghijklmnop"];
const ids = (hits: readonly Hit[]) => hits.map((h) => h.entityId).join("");

describe("searchTool with paging", () => {
  test("pages stay disjoint when lists agree only deep down", async () => {
    // "z" is last in one list and first in the other: read to the page's own
    // end, the lists would fuse in another order on every page.
    const list = (s: string): Hit[] => [...s].map((c) => ({ ...hit(c) }));
    const hit = (c: string): Hit => ({ entityId: c, kind: "k", slug: c, name: c, score: 1 });
    const extraLegs = async () => ({ one: list("abcdez"), two: list("zpqers") });
    const pages: string[] = [];
    for (const offset of [0, 2, 4, 6, 8])
      pages.push(
        ids(
          (await searchTool(depsWith([]), { query: "q", limit: 2, offset }, { extraLegs })).fused,
        ),
      );
    expect([...pages.join("")].sort().join("")).toBe("abcdepqrsz");
  });

  test("refuses a page past maxDepth with a message that says what would work", async () => {
    const d = depsWith(letters);
    const at = (offset: number, limit: number) => searchTool(d, { query: "q", offset, limit });
    expect((await at(5, 5)).fused).toHaveLength(5);
    await expect(at(6, 5)).rejects.toThrow("offset 6 with limit 5 goes past result 10");
    await expect(at(6, 5)).rejects.toThrow("use a limit of at most 4");
    await expect(at(10, 1)).rejects.toThrow("use a narrower query");
    expect(() => pageWindow(-1, 5, 10)).toThrow("whole number");
  });

  test("the last page ends the list, or says that reading stopped", async () => {
    const last = await searchTool(depsWith(["a", "b", "c"]), { query: "q", limit: 2, offset: 2 });
    expect(last).toMatchObject({
      page: { offset: 2, nextOffset: null },
      truncated: { fused: false },
      guidance: "1 shown; end of the list.",
    });
    const stopped = await searchTool(depsWith(letters), { query: "q", limit: 5, offset: 5 });
    expect(stopped).toMatchObject({
      page: { offset: 5, nextOffset: null },
      truncated: { fused: true },
      guidance: "5 shown; search reads no further, so narrow the query for more.",
    });
  });

  test("a leg that ran short before the depth is not called the end of the list", async () => {
    const extraLegs = async () => ({ pool: { items: [], truncated: true } });
    const r = await searchTool(depsWith(["a"]), { query: "q", limit: 5 }, { extraLegs });
    expect(r).toMatchObject({
      page: { nextOffset: null },
      truncated: { fused: true, pool: true },
      guidance: "1 shown; end of what search read, so some may be missing.",
    });
  });

  test("the app's filter drops hits before the page is cut, a rerank stays on it", async () => {
    const strategies: SearchStrategies = {
      filter: (h) => h.entityId !== "b",
      rerank: async (_q, hits) => [...hits].reverse(),
    };
    const at = async (offset: number) =>
      ids(
        (await searchTool(depsWith(letters), { query: "q", limit: 3, offset }, strategies)).fused,
      );
    expect(await at(0)).toBe("dca");
    expect(await at(3)).toBe("gfe");
    const listing = depsWith(letters, { filters: { surface: surfaceFilter(spec) } });
    const r = await searchTool(
      listing,
      { query: "", limit: 3, filters: { surface: "notes" } },
      strategies,
    );
    expect(ids(r.fused)).toBe("acd");
  });

  test("offset, count and filters need the option that declares them", async () => {
    const { paging: _off, ...d } = depsWith(letters);
    await expect(searchTool(d, { query: "q", offset: 0 })).rejects.toThrow("need PackDeps.paging");
    await expect(searchTool(d, { query: "q", count: true })).rejects.toThrow(/PackDeps.paging/);
    await expect(searchTool(d, { query: "q", filters: { since: "2026-01-01" } })).rejects.toThrow(
      'no filter "since"',
    );
  });

  test("an extra leg cannot take truncated.fused", async () => {
    const extraLegs = async () => ({ fused: [] });
    await expect(searchTool(depsWith([]), { query: "q" }, { extraLegs })).rejects.toThrow(
      'extra leg "fused" is taken while PackDeps.paging is set',
    );
  });
});

describe("guidance", () => {
  const line = (o: Partial<Parameters<typeof pagingGuidance>[0]>) =>
    pagingGuidance({
      page: { offset: 0, nextOffset: 20 },
      window: { offset: 0, limit: 20, depth: 200 },
      shown: 20,
      more: true,
      filters: true,
      ...o,
    });
  const count = { matched: 47, capped: false, basis: "lexical-all" } as const;

  test("says how much there is and how to read on", () => {
    expect(line({})).toBe("20 shown; pass offset 20 to read on.");
    expect(line({ count })).toBe("47 match (every word); 20 shown; pass offset 20 to read on.");
    const capped = { matched: 200, capped: true, basis: "lexical-any" } as const;
    expect(line({ count: capped })).toBe(
      "At least 200 match (any word); 20 shown; pass offset 20 to read on. Narrow with a filter before counting.",
    );
    expect(line({ count: capped, filters: false })).toEndWith("Narrow the query before counting.");
    const ended = { page: { offset: 0, nextOffset: null }, more: false };
    expect(line({ ...ended, shown: 4, count: { ...count, matched: 1 } })).toBe(
      "1 matches (every word); 4 shown, near matches included; end of the list.",
    );
    expect(line({ ...ended, shown: 0, count: { ...count, matched: 0 } })).toBe(
      "0 match (every word); none shown; end of the list.",
    );
  });

  test("names the limit that fits when the same one would be refused", () => {
    const window = { offset: 150, limit: 30, depth: 200 };
    const page = { offset: 150, nextOffset: 180 };
    expect(line({ window, page, shown: 30 })).toBe(
      "30 shown; pass offset 180 with limit 20 to read on.",
    );
    expect(pageWindow(180, 20, 200).offset).toBe(180);
    expect(() => pageWindow(180, 30, 200)).toThrow("use a limit of at most 20");
  });

  test("never passes the envelope's limit", () => {
    const big = Number.MAX_SAFE_INTEGER;
    const longest = line({
      page: { offset: big - 1, nextOffset: null },
      shown: big,
      count: { matched: big, capped: true, basis: "lexical-all" },
    });
    expect(Buffer.byteLength(longest)).toBeLessThan(GUIDANCE_MAX_BYTES);
  });
});

describe("the registered search", () => {
  type Config = { description: string; inputSchema: z.ZodType; outputSchema: z.ZodType };
  function register(d: PackDeps, o: Partial<PackOptions> = {}) {
    const tools: { config: Config; call: (a: JsonObject) => Promise<ToolAnswer> }[] = [];
    const server = {
      registerTool: (_n: string, config: Config, call: (a: JsonObject) => Promise<ToolAnswer>) =>
        tools.push({ config, call }),
    } as unknown as McpServer;
    registerGraphTools(server, { prefix: "lib", tools: ["search"], deps: d, ...o });
    const [tool] = tools;
    if (!tool) throw new Error("not registered");
    const json = (s: z.ZodType) =>
      z.toJSONSchema(s) as { properties: Record<string, { description?: string }> };
    return { ...tool, inputs: json(tool.config.inputSchema).properties, json };
  }
  const filters = { surface: surfaceFilter(spec), ...dateRangeFilter(trusted("e.attrs->>'d'")) };

  test("has one input per filter, and paging's inputs and sentence only with paging", () => {
    const { paging: _off, ...unpaged } = depsWith([], { filters });
    const filtered = register(unpaged);
    expect(Object.keys(filtered.inputs)).toEqual([
      "query",
      "kinds",
      "limit",
      "surface",
      "since",
      "until",
    ]);
    expect(filtered.inputs.surface?.description).toBe("Only records that come from this source.");
    expect(filtered.config.description).toBe(DESCRIPTIONS.search);
    const paged = register(depsWith([]));
    expect(Object.keys(paged.inputs)).toEqual(["query", "kinds", "limit", "offset", "count"]);
    expect(paged.config.description).toBe(DESCRIPTIONS.search + PAGING_NOTE);
    expect(paged.config.inputSchema.safeParse({ query: "" }).success).toBe(false);
  });

  test("a filter's value is checked as an input", () => {
    const { config } = register(depsWith([], { filters }));
    const ok = (v: JsonObject) => config.inputSchema.safeParse({ query: "", ...v }).success;
    expect(ok({ since: "2026-03-01", until: "2026-03-01T10:00Z", surface: "notes" })).toBe(true);
    for (const bad of ["2026-02-30", "soon", "0000-01-01"]) expect(ok({ since: bad })).toBe(false);
    expect(ok({ surface: "elsewhere" })).toBe(false);
  });

  test("answers a page that passes its own schema and the conformance kit", async () => {
    const { call, config } = register(depsWith(letters, { filters }, 12));
    const args = { query: "q", limit: 4, count: true, since: "2026-01-01" };
    const r = await call(args);
    expect(r.structuredContent).toMatchObject({
      page: { offset: 0, nextOffset: 4 },
      count: { matched: 12, capped: false, basis: "lexical-all" },
      guidance: "12 match (every word); 4 shown; pass offset 4 to read on.",
    });
    expect(config.outputSchema.safeParse(r.structuredContent).success).toBe(true);
    expect(
      await runConformance(
        async (_t, a) => call(a),
        [{ tool: "lib_search", args, check: { paging: true } }],
      ),
    ).toEqual([]);
  });

  test("a call the client can correct answers isError with the reason; any other error still throws", async () => {
    const { call } = register(depsWith(letters, { filters }));
    const deep = await call({ query: "q", offset: 9, limit: 5 });
    expect(deep.isError).toBe(true);
    expect(JSON.parse(deep.content?.[0]?.text ?? "").error).toContain("goes past result 10");
    const empty = await call({ query: " " });
    expect(JSON.parse(empty.content?.[0]?.text ?? "")).toEqual({
      error: "give a query, or at least one filter",
    });
    const broken = register(depsWith([]), {
      extend: {
        search: {
          replace: async () => {
            throw new Error("internal detail");
          },
        },
      },
    });
    await expect(broken.call({ query: "q" })).rejects.toThrow("internal detail");
  });

  test("the app's guidance option wins over the page's line, and null removes it", async () => {
    const said = async (guidance: PackOptions["guidance"]) =>
      (
        await register(depsWith(letters), guidance ? { guidance } : {}).call({
          query: "q",
          limit: 2,
        })
      ).structuredContent as { guidance?: string | null };
    expect((await said(undefined)).guidance).toBe("2 shown; pass offset 2 to read on.");
    expect((await said(() => undefined)).guidance).toBe("2 shown; pass offset 2 to read on.");
    expect((await said(() => "Ours.")).guidance).toBe("Ours.");
    expect((await said(() => null)).guidance).toBeNull();
  });

  test("bad options are refused when the tool is registered", () => {
    const filter: SearchFilter = { input: z.string(), describe: "d", where: () => sql`true` };
    const bad = (over: Partial<PackDeps>, o?: Partial<PackOptions>) => () =>
      register(depsWith([], over), o);
    for (const name of ["query", "kinds", "limit", "offset", "count"])
      expect(bad({ filters: { [name]: filter } })).toThrow(`filter "${name}" is a core input`);
    expect(bad({ filters: { "a b": filter } })).toThrow('bad filter name "a b"');
    expect(bad({ paging: { maxDepth: 9 } })).toThrow("maxDepth must be an integer of at least 10");
    expect(bad({ paging: { countCap: 0 } })).toThrow("countCap must be an integer of at least 1");
    const inputs = { mine: z.string() };
    expect(bad({ filters: { mine: filter } }, { extend: { search: { inputs } } })).toThrow(
      'input "mine" is a core input',
    );
  });
});

test("checkEnvelope checks page and count only for a paged answer", () => {
  const base = {
    citations: [],
    coverage: null,
    truncated: {},
    untrusted: { fields: [], notice: "n" },
  };
  const check = (o: JsonObject) => checkEnvelope({ ...base, ...o }, { paging: true });
  const count = { matched: 3, capped: false, basis: "filters" };
  expect(check({ page: { offset: 0, nextOffset: null }, count })).toEqual([]);
  expect(check({})).toEqual([]);
  expect(checkEnvelope({ ...base, page: 3, count: 4 })).toEqual([]);
  expect(check({ page: 3 })).toEqual(["page.offset is not a whole number"]);
  for (const nextOffset of [5, 4, 5.5, "6"])
    expect(check({ page: { offset: 5, nextOffset } })).toEqual([
      "page.nextOffset is not null or a whole number past page.offset",
    ]);
  expect(check({ page: { offset: 0 } })).toHaveLength(1);
  expect(check({ count: { matched: -1, capped: 1, basis: "vector" } })).toEqual([
    "count.matched is not a whole number",
    "count.capped is not a boolean",
    "count.basis is not lexical-all, lexical-any or filters",
  ]);
});
