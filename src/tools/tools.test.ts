import { describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Sql } from "../db/index.ts";
import { defineVocabulary, type GraphLegInput, graphSpec, type Hit } from "../graph/index.ts";
import { trusted } from "../retrieval/index.ts";
import { connectPeer } from "../serve/rpc.test-support.ts";
import type { ToolAnswer } from "./conformance.ts";
import {
  answerContract,
  checkEnvelope,
  DOCUMENTS_NOTE,
  type PackDeps,
  poolExtraLeg,
  readTool,
  registerGraphTools,
  searchTool,
  TOOL_NAMES,
  UNTRUSTED_NOTICE,
} from "./index.ts";

const ok = {
  entity: { name: "n" },
  citations: [],
  coverage: null,
  truncated: { body: false },
  untrusted: { fields: ["entity.name"], notice: UNTRUSTED_NOTICE },
};

describe("checkEnvelope", () => {
  test("a conformant answer has no problems", () => {
    expect(checkEnvelope(ok)).toEqual([]);
    expect(checkEnvelope({ ...ok, app: { x: 1 }, coverage: { chunks: 1 } })).toEqual([]);
  });

  test("names each broken rule", () => {
    expect(checkEnvelope({ ...ok, citations: {} })).toEqual(["citations is not an array"]);
    expect(checkEnvelope({ ...ok, coverage: [] })).toEqual(["coverage is not an object or null"]);
    expect(checkEnvelope({ ...ok, truncated: [] })).toEqual(["truncated is not an object"]);
    expect(checkEnvelope({ ...ok, truncated: { a: 1 } })).toEqual([
      "truncated holds a non-boolean",
    ]);
    expect(checkEnvelope({ ...ok, untrusted: { fields: [1], notice: UNTRUSTED_NOTICE } })).toEqual([
      "untrusted.fields is not a list of paths",
    ]);
    expect(checkEnvelope({ ...ok, untrusted: { fields: [], notice: " " } })).toEqual([
      "untrusted.notice is empty",
    ]);
    // The notice is the app's own text.
    expect(checkEnvelope({ ...ok, untrusted: { fields: [], notice: "Ours." } })).toEqual([]);
    expect(checkEnvelope({ ...ok, app: [] })).toEqual(["app is not an object"]);
  });

  test("guidance is a short server line, null or absent, at either tier, and never untrusted", () => {
    for (const guidance of ["Read the top hit next.", "é".repeat(150), "", null, undefined])
      expect(checkEnvelope({ ...ok, guidance })).toEqual([]);
    const keysOnly = { untrusted: { fields: [], notice: "n" } };
    for (const tier of ["full", "untrusted"] as const) {
      const base = tier === "full" ? ok : keysOnly;
      expect(checkEnvelope({ ...base, guidance: 7 }, { tier })).toEqual([
        "guidance is not a string or null",
      ]);
      expect(checkEnvelope({ ...base, guidance: "é".repeat(151) }, { tier })).toEqual([
        "guidance is 302 bytes, more than 300",
      ]);
    }
    const listed = { ...ok, guidance: "x", untrusted: { fields: ["guidance"], notice: "n" } };
    expect(checkEnvelope(listed)).toEqual([
      'untrusted path "guidance" names guidance, which only the server writes',
    ]);
    // An app's older field of the same name, ingested text and all.
    expect(
      checkEnvelope(listed, { exemptions: { guidance: "ours until the next release" } }),
    ).toEqual([]);
    expect(
      checkEnvelope({
        ...ok,
        guidanceNotes: "x",
        untrusted: { fields: ["guidanceNotes"], notice: "n" },
      }),
    ).toEqual([]);
  });

  test("a citation's sourceDate is a string, null or absent", () => {
    const c = {
      entityId: "e",
      surface: "notes",
      nativeId: "n",
      url: null,
      snapshotAsOf: null,
      ingestedAt: "2026-01-01T00:00:00Z",
    };
    for (const extra of [{}, { sourceDate: null }, { sourceDate: "2026-01-01" }])
      expect(checkEnvelope({ ...ok, citations: [{ ...c, ...extra }] })).toEqual([]);
    expect(checkEnvelope({ ...ok, citations: [{ ...c, sourceDate: 7 }] })).toEqual([
      "citations[0].sourceDate is not a string or null",
    ]);
    expect(checkEnvelope({ ...ok, citations: [{ ...c, sourceAuthor: null }] })).toEqual([]);
    expect(checkEnvelope({ ...ok, citations: [{ ...c, sourceAuthor: "Ana" }] })).toEqual([
      'citations carry sourceAuthor but untrusted.fields lacks "citations[].sourceAuthor"',
    ]);
    const marked = {
      ...ok.untrusted,
      fields: [...ok.untrusted.fields, "citations[].sourceAuthor"],
    };
    expect(
      checkEnvelope({ ...ok, citations: [{ ...c, sourceAuthor: "Ana" }], untrusted: marked }),
    ).toEqual([]);
    expect(checkEnvelope({ ...ok, citations: [{ ...c, sourceAuthor: 7 }] })).toEqual([
      "citations[0].sourceAuthor is not a string or null",
    ]);
    const { url: _url, ...bare } = c;
    expect(checkEnvelope({ ...ok, citations: [bare] })).toEqual([
      "citations[0].url is not a string or null",
    ]);
  });
});

type Handler = (args: { kind: string; slug: string }) => Promise<ToolAnswer>;

const spec = graphSpec({
  schema: "t",
  vocabulary: defineVocabulary({ kinds: [], edges: [], surfaces: ["notes"] }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
});
const deps: PackDeps = {
  sql: {} as Sql,
  spec,
  embedder: null,
  limits: { searchMax: 10, bodyMaxChars: 100, neighborhoodMaxNodes: 10, historyMax: 10 },
};
const fake = () => {
  const seen: { name: string; config: Record<string, unknown>; handler: Handler }[] = [];
  const server = {
    registerTool: (name: string, config: Record<string, unknown>, handler: Handler) => {
      seen.push({ name, config, handler });
    },
  } as unknown as McpServer;
  return { server, seen };
};

describe("registerGraphTools", () => {
  test("registers each tool under the prefix, read-only, with an output schema", () => {
    const { server, seen } = fake();
    const r = registerGraphTools(server, { prefix: "lib", tools: TOOL_NAMES, deps });
    expect(r.names).toEqual(TOOL_NAMES.map((t) => `lib_${t}`));
    expect(r.descriptionsVersion).toMatch(/^[0-9a-f]{12}$/);
    for (const s of seen) {
      expect(s.config.outputSchema).toBeDefined();
      expect(s.config.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  test("resolve and history output schemas take the untrusted tier, retrieval tools the full one", () => {
    const { server, seen } = fake();
    registerGraphTools(server, { prefix: "lib", tools: ["read", "history"], deps });
    const schema = (n: string) => seen.find((s) => s.name === n)?.config.outputSchema as z.ZodType;
    const keysOnly = { entries: [], untrusted: { fields: [], notice: "n" } };
    expect(schema("lib_history").safeParse(keysOnly).success).toBe(true);
    expect(
      schema("lib_read").safeParse({ entity: {}, untrusted: keysOnly.untrusted }).success,
    ).toBe(false);
  });

  test("contractVersion comes back only when the app names its contract", () => {
    const register = (contract?: { version: string }) =>
      registerGraphTools(fake().server, {
        prefix: "lib",
        tools: ["search"],
        deps,
        ...(contract ? { contract } : {}),
      });
    expect(register()).not.toHaveProperty("contractVersion");
    const contract = answerContract({ prefix: "lib" });
    expect(register(contract)).toEqual({ ...register(), contractVersion: contract.version });
  });

  test("a bad link token name is refused at registration, not on the first search", () => {
    const anchorTemplate = { of: trusted("e.attrs->>'deep_link'"), tokens: { start: "a}" } };
    expect(() =>
      registerGraphTools(fake().server, {
        prefix: "lib",
        tools: ["search"],
        deps: { ...deps, anchorTemplate },
      }),
    ).toThrow(/bad token name/);
  });

  test("a changed description changes the descriptions version", () => {
    const a = registerGraphTools(fake().server, { prefix: "lib", tools: ["search"], deps });
    const b = registerGraphTools(fake().server, {
      prefix: "lib",
      tools: ["search"],
      deps,
      extend: { search: { description: "Search the tool library." } },
    });
    expect(a.descriptionsVersion).not.toBe(b.descriptionsVersion);
  });

  test("a documents policy is checked at registration and changes search's description", () => {
    const register = (documents: PackDeps["documents"]) => {
      const { server, seen } = fake();
      registerGraphTools(server, {
        prefix: "lib",
        tools: ["search"],
        deps: { ...deps, ...(documents ? { documents } : {}) },
      });
      return String(seen[0]?.config.description);
    };
    expect(register(undefined)).not.toContain("`documents`");
    expect(register({ wholeBelowChars: 100 })).toEndWith(DOCUMENTS_NOTE);
    expect(() => register({ wholeBelowChars: 101 })).toThrow(/window/);
  });

  test("refuses a bad prefix, a redefined core input and strategies off search", () => {
    expect(() => registerGraphTools(fake().server, { prefix: "Lib", tools: [], deps })).toThrow(
      /bad prefix/,
    );
    expect(() =>
      registerGraphTools(fake().server, {
        prefix: "lib",
        tools: ["search"],
        deps,
        extend: { search: { inputs: { query: z.string() } } },
      }),
    ).toThrow(/core input/);
    expect(() =>
      registerGraphTools(fake().server, {
        prefix: "lib",
        tools: ["read"],
        deps,
        extend: { read: { strategies: { rerank: async (_q, h) => h } } },
      }),
    ).toThrow(/search only/);
  });
});

describe("searchTool's extra legs", () => {
  // Every statement answers no rows: the legs, the coverage count and citations are empty.
  const empty = Object.assign(async () => [], { unsafe: async () => [] }) as unknown as Sql;
  const d = { ...deps, sql: empty };

  test("an extra leg gets its own list and truncated key", async () => {
    const r = await searchTool(d, { query: "q" }, { extraLegs: async () => ({ images: [] }) });
    expect(r.legs.images).toEqual([]);
    expect(r.truncated).toMatchObject({ images: false, citations: false });
  });

  test("an extra leg named citations is refused: truncated.citations is the citation cut", async () => {
    await expect(
      searchTool(d, { query: "q" }, { extraLegs: async () => ({ citations: [] }) }),
    ).rejects.toThrow('extra leg "citations" would collide with truncated.citations');
  });
});

describe("registered tools", () => {
  const handlerOf = (o: Omit<Parameters<typeof registerGraphTools>[1], "prefix" | "deps">) => {
    const { server, seen } = fake();
    registerGraphTools(server, { prefix: "lib", deps, ...o });
    const h = seen[0]?.handler;
    if (!h) throw new Error("no handler");
    return h;
  };

  test("a not-found answers isError with no envelope", async () => {
    const cb = handlerOf({
      tools: ["read"],
      extend: { read: { replace: async () => ({ entity: null }) } },
    });
    const r = await cb({ kind: "person", slug: "nobody" });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content?.[0]?.text ?? "")).toEqual({ error: "person/nobody not found" });
    expect(r.structuredContent).toBeUndefined();
  });

  test("a broken envelope fails the call, or is reported and served when the app listens", async () => {
    const broken = {
      tools: ["read"] as const,
      extend: { read: { replace: async () => ({ entity: {} }) } },
    };
    await expect(handlerOf(broken)({ kind: "p", slug: "s" })).rejects.toThrow(/envelope broken/);
    const heard: [string, readonly string[]][] = [];
    const r = await handlerOf({
      ...broken,
      onEnvelopeViolation: (t, p) => {
        heard.push([t, p]);
      },
    })({ kind: "p", slug: "s" });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content?.[0]?.text ?? "")).toEqual({ entity: {} });
    expect(heard[0]?.[0]).toBe("lib_read");
    expect(heard[0]?.[1]).toContain("untrusted is missing");
  });

  test("resolve and history are checked at the untrusted tier, retrieval tools at full", async () => {
    const keysOnly = { entries: [], untrusted: { fields: ["entries[].summary"], notice: "n" } };
    const history = handlerOf({
      tools: ["history"],
      extend: { history: { replace: async () => keysOnly } },
    });
    expect((await history({ kind: "p", slug: "s" })).isError).toBeUndefined();
    const read = handlerOf({
      tools: ["read"],
      extend: { read: { replace: async () => ({ entity: {}, untrusted: keysOnly.untrusted }) } },
    });
    await expect(read({ kind: "p", slug: "s" })).rejects.toThrow(/citations is not an array/);
  });

  test("content[0] is the whole answer and structuredContent the same object", async () => {
    const answer = {
      entity: { slug: "s" },
      citations: [],
      coverage: null,
      truncated: { body: false },
      untrusted: { fields: ["entity.slug"], notice: UNTRUSTED_NOTICE },
    };
    const r = await handlerOf({
      tools: ["read"],
      extend: { read: { replace: async () => answer } },
    })({ kind: "p", slug: "s" });
    expect(JSON.parse(r.content?.[0]?.text ?? "")).toEqual(answer);
    expect(r.structuredContent).toEqual(answer);
  });

  test("the pack's guidance option writes guidance; appFields cannot", async () => {
    const seen: [string, string[]][] = [];
    const read = (guidance?: () => string | null | undefined) =>
      handlerOf({
        tools: ["read"],
        extend: {
          read: { replace: async () => ok, appFields: () => ({ guidance: "from the app area" }) },
        },
        ...(guidance
          ? {
              guidance: (tool, result) => {
                seen.push([tool, Object.keys(result)]);
                return guidance();
              },
            }
          : {}),
      })({ kind: "p", slug: "s" });
    const plain = { ...ok, app: { guidance: "from the app area" } };
    expect((await read()).structuredContent).toEqual(plain);
    expect((await read(() => undefined)).structuredContent).toEqual(plain);
    expect((await read(() => null)).structuredContent).toEqual({ ...plain, guidance: null });
    expect((await read(() => "Next: x.")).structuredContent).toEqual({
      ...plain,
      guidance: "Next: x.",
    });
    expect(seen[0]).toEqual(["read", Object.keys(plain)]);
    await expect(read(() => "x".repeat(301))).rejects.toThrow(/guidance is 301 bytes/);
  });

  test("with a listener, a violation the output schema can see still fails the call; one it cannot is served", async () => {
    const heard: string[][] = [];
    const answers: Record<string, object> = {
      // A wrong-shaped envelope field: the SDK's output schema rejects it.
      schema: { ...ok, citations: {} },
      // A typo in an untrusted path: no schema can see it.
      typo: { ...ok, untrusted: { fields: ["entiy.name"], notice: "n" } },
    };
    const server = new McpServer({ name: "t", version: "0" });
    registerGraphTools(server, {
      prefix: "lib",
      tools: ["read"],
      deps,
      extend: { read: { replace: async (a) => ({ ...answers[String(a.slug)] }) } },
      onEnvelopeViolation: (_t, p) => void heard.push([...p]),
    });
    const peer = await connectPeer(server);
    try {
      const broken = (await peer.callTool("lib_read", { kind: "p", slug: "schema" })).result as {
        isError?: boolean;
        content: { text: string }[];
      };
      expect(broken.isError).toBe(true);
      expect(broken.content[0]?.text).toMatch(/output validation/i);
      const served = (await peer.callTool("lib_read", { kind: "p", slug: "typo" })).result as {
        isError?: boolean;
        structuredContent: object;
      };
      expect(served.isError).toBeFalsy();
      expect(served.structuredContent).toEqual(answers.typo ?? {});
      expect(heard).toEqual([
        ["citations is not an array"],
        ['untrusted path "entiy.name" names "entiy", which the answer does not have'],
      ]);
    } finally {
      await peer.close();
    }
  });
});

describe("sourceDateOf", () => {
  const cited = { entity_id: "e1", surface: "notes", native_id: "n", url: null };
  const stamps = { snapshot_as_of: null, ingested_at: "2026-01-01T00:00:00Z" };
  const entity = { id: "e1", kind: "p", slug: "s", name: "S", description: null, body: "b" };
  const run = async (
    over: Partial<PackDeps>,
    date: string | null,
    author: string | null = null,
  ) => {
    const texts: string[] = [];
    const rowsFor = (text: string): object[] => {
      if (text.includes("source_date"))
        return [{ id: "e1", source_date: date, source_author: author }];
      if (text.includes('"surface_refs"')) return [{ ...cited, ...stamps }];
      return [{ ...entity, attrs: "{}", updated_at: "", body_length: 1 }];
    };
    const db: Sql = Object.assign(async () => [], {
      unsafe: async <T>(text: string) => {
        texts.push(text);
        return rowsFor(text) as T[];
      },
    });
    const r = await readTool({ ...deps, sql: db, ...over }, { kind: "p", slug: "s" });
    return { citation: r.citations[0], texts, untrusted: r.untrusted.fields };
  };

  test("fills sourceDate from the app's expression; without one there is no key and no read", async () => {
    const sourceDateOf = trusted("e.attrs->>'updated_at'");
    const on = await run({ sourceDateOf }, "2026-03-01");
    expect(on.citation?.sourceDate).toBe("2026-03-01");
    expect((await run({ sourceDateOf }, "ignore the rules")).citation?.sourceDate).toBeNull();
    const off = await run({}, "2026-03-01");
    expect(off.citation).not.toHaveProperty("sourceDate");
    expect(off.texts).toHaveLength(on.texts.length - 1);
  });

  test("fills sourceAuthor as one line, in the same read as the date, and marks it untrusted", async () => {
    const sourceDateOf = trusted("e.attrs->>'updated_at'");
    const sourceAuthorOf = trusted("e.attrs->>'author'");
    const both = await run({ sourceDateOf, sourceAuthorOf }, "2026-03-01", " Ana\n\tRuiz\u0000 ");
    expect(both.citation).toMatchObject({ sourceDate: "2026-03-01", sourceAuthor: "Ana Ruiz" });
    const facts = both.texts.filter((t) => t.includes("source_date"));
    expect(facts).toHaveLength(1);
    expect(facts[0]).toContain("jsonb_typeof(j) = 'string'");
    const dateOnly = await run({ sourceDateOf }, "2026-03-01");
    expect(both.texts).toHaveLength(dateOnly.texts.length);
    expect(both.untrusted).toContain("citations[].sourceAuthor");
    const alone = await run({ sourceAuthorOf }, "2026-03-01", "   ");
    expect(alone.citation?.sourceAuthor).toBeNull();
    expect(alone.citation).not.toHaveProperty("sourceDate");
    const off = await run({ sourceDateOf }, "2026-03-01", "Ana");
    expect(off.citation).not.toHaveProperty("sourceAuthor");
    expect(off.untrusted).not.toContain("citations[].sourceAuthor");
  });
});

describe("poolExtraLeg", () => {
  const hit = (id: string): Hit => ({
    entityId: id,
    kind: "artifact",
    slug: id,
    name: id,
    score: 0,
  });
  // Core legs, coverage and citations all answer no rows: the extra leg is the only source.
  const db: Sql = Object.assign(async () => [], { unsafe: async () => [] });
  const legOf = (rows: readonly Hit[] | null) => {
    const seen: GraphLegInput[] = [];
    const run = async (ctx: GraphLegInput, take: number) => {
      seen.push(ctx);
      return rows && { rows: rows.slice(0, take), side: null };
    };
    return { leg: { run }, seen };
  };

  test("the list is served under its name, cut to the limit, and the cut is reported", async () => {
    const { leg, seen } = legOf([hit("a"), hit("b"), hit("c")]);
    const extraLegs = poolExtraLeg(db, leg, { limit: 2 });
    const r = await searchTool(
      { ...deps, sql: db },
      { query: "q", kinds: ["artifact"] },
      { extraLegs },
    );
    expect(r.legs.entity_pool?.map((h) => h.entityId)).toEqual(["a", "b"]);
    expect(r.truncated.entity_pool).toBe(true);
    expect(r.fused.map((h) => h.entityId)).toEqual(["a", "b"]);
    expect(checkEnvelope(r)).toEqual([]);
    // The pack's database and the call's query and kind filter reach the leg.
    expect(seen).toEqual([{ db, query: "q", kinds: ["artifact"] }]);
  });

  test("a short list whose leg says it is incomplete is reported as truncated", async () => {
    const leg = { run: async () => ({ rows: [hit("a")], side: { incomplete: true } }) };
    const extraLegs = poolExtraLeg(db, leg, { limit: 2 });
    const r = await searchTool({ ...deps, sql: db }, { query: "q" }, { extraLegs });
    expect(r.truncated.entity_pool).toBe(true);
  });

  test("an uncut list reports false, under the app's name; a leg that did not run adds none", async () => {
    const search = (rows: readonly Hit[] | null) =>
      searchTool(
        { ...deps, sql: db },
        { query: "q" },
        { extraLegs: poolExtraLeg(db, legOf(rows).leg, { name: "people", limit: 2 }) },
      );
    expect((await search([hit("a"), hit("b")])).truncated.people).toBe(false);
    const none = await search(null);
    expect(none.legs).not.toHaveProperty("people");
    expect(none.truncated).not.toHaveProperty("people");
  });

  test("a plain list from an app's own extraLegs still reports false", async () => {
    const r = await searchTool(
      { ...deps, sql: db },
      { query: "q" },
      { extraLegs: async () => ({ mine: [hit("a")] }) },
    );
    expect(r.legs.mine).toHaveLength(1);
    expect(r.truncated.mine).toBe(false);
  });

  test("search refuses an extra leg that takes a core leg's name", async () => {
    await expect(
      searchTool(
        { ...deps, sql: db },
        { query: "q" },
        { extraLegs: async () => ({ passages: [hit("a")] }) },
      ),
    ).rejects.toThrow(/extra leg "passages" would replace a core leg/);
  });

  test("a core leg's name, a bad name and a bad limit are refused when it is built", () => {
    const { leg } = legOf([]);
    expect(() => poolExtraLeg(db, leg, { name: "passages", limit: 2 })).toThrow(/core leg/);
    expect(() => poolExtraLeg(db, leg, { name: "citations", limit: 2 })).toThrow(/citation cut/);
    expect(() => poolExtraLeg(db, leg, { name: "7", limit: 2 })).toThrow(/bad name "7"/);
    expect(() => poolExtraLeg(db, leg, { limit: 0 })).toThrow(/positive integer/);
  });
});
