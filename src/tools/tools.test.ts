import { describe, expect, test } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Sql } from "../db/index.ts";
import { defineVocabulary, graphSpec } from "../graph/index.ts";
import type { ToolAnswer } from "./conformance.ts";
import {
  checkEnvelope,
  DOCUMENTS_NOTE,
  type PackDeps,
  registerGraphTools,
  TOOL_NAMES,
  UNTRUSTED_NOTICE,
} from "./index.ts";

const ok = {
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
});
