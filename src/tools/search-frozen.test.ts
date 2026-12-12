import { expect, test } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Sql } from "../db/index.ts";
import { defineVocabulary, graphSpec } from "../graph/index.ts";
import { type PackDeps, registerGraphTools } from "./index.ts";

// Search with `paging` and `filters` unset, frozen before either existed: its
// schemas, description, statements and answer. An upgrade alone changes none.

const row = { entity_id: "e1", kind: "artifact", slug: "s", name: "S", score: 0.5 };
const passage = { idx: 0, text: "t", char_start: 0, char_end: 1 };

test("without paging or filters, search is what it was before them", async () => {
  const statements: object[] = [];
  const db: Sql = Object.assign(async () => [], {
    unsafe: async <T>(text: string, params: readonly unknown[] = []) => {
      statements.push({ text, params });
      if (text.includes("<=>")) return [{ ...row, ...passage, returned: 1, more: false }] as T[];
      if (text.includes("count(*)")) return [{ chunks: 1, embedded: 1 }] as T[];
      if (text.includes('"surface_refs"')) return [] as T[];
      return [{ ...row, ...(text.includes('"chunks"') ? passage : {}) }] as T[];
    },
  });
  const deps: PackDeps = {
    sql: db,
    spec: graphSpec({
      schema: "t",
      vocabulary: defineVocabulary({ kinds: [], edges: [], surfaces: ["notes"] }),
      languages: [{ code: "en", config: "english" }],
      dims: 4,
    }),
    embedder: { model: "fixed", dims: 4, embed: async () => [[1, 0, 0, 0]] },
    limits: { searchMax: 10, bodyMaxChars: 100, neighborhoodMaxNodes: 10, historyMax: 10 },
  };
  type Config = { description: string; inputSchema: z.ZodType; outputSchema: z.ZodType };
  type Call = (args: object) => Promise<{ content: { text: string }[] }>;
  const tools: { config: Config; call: Call }[] = [];
  const server = {
    registerTool: (_name: string, config: Config, call: Call) => tools.push({ config, call }),
  } as unknown as McpServer;
  const { descriptionsVersion } = registerGraphTools(server, {
    prefix: "lib",
    tools: ["search"],
    deps,
  });
  const [tool] = tools;
  if (!tool) throw new Error("search was not registered");
  const answer = await tool.call({ query: "q", kinds: ["artifact"], limit: 3 });
  expect({
    description: tool.config.description,
    descriptionsVersion,
    input: z.toJSONSchema(tool.config.inputSchema),
    output: z.toJSONSchema(tool.config.outputSchema),
    statements,
    answer: answer.content[0]?.text,
  }).toMatchSnapshot();
});
