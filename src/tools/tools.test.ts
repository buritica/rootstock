import { describe, expect, test } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Sql } from "../db/index.ts";
import { defineVocabulary, graphSpec } from "../graph/index.ts";
import {
  checkEnvelope,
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
      "untrusted is missing or changed",
    ]);
    expect(checkEnvelope({ ...ok, untrusted: { fields: [], notice: "trust me" } })).toEqual([
      "untrusted is missing or changed",
    ]);
    expect(checkEnvelope({ ...ok, app: [] })).toEqual(["app is not an object"]);
  });
});

describe("registerGraphTools", () => {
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
    const seen: { name: string; config: Record<string, unknown> }[] = [];
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        seen.push({ name, config });
      },
    } as unknown as McpServer;
    return { server, seen };
  };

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
