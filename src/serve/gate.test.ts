// The gate on every request but tools/call (0.33.0): resources, prompts and
// skills are served only to callers holding their scope, a denial answers
// like a missing entry, unknown methods are refused, and reads reach the call
// log. Run on every entry and both protocol eras.

import { describe, expect, test } from "bun:test";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { emptyEnvelope } from "../tools/envelope.ts";
import { envelopeOutputSchema, envelopeResult } from "../tools/index.ts";
import { registerFeedbackTool } from "./feedback.ts";
import { installGate, PASS_THROUGH, requestMetaOf, withSeamExtra } from "./gate.ts";
import { sdkLogger } from "./sdk-options.ts";
import {
  fakeAuth,
  HANDLER_JSON,
  makeService,
  mcpRequest,
  noLimits,
  registerSynthetic,
  rpcOf,
  TRANSPORT_EMPTY,
  TRANSPORT_TEXT,
} from "./service.test-support.ts";
import { loadServeSkills, memorySkillFiles, mergeSkillFiles } from "./skills.ts";
import { defineToolScopes, type ServeProfile, type UsageWiring } from "./types.ts";

const MODERN = "2026-07-28";

const SCOPES = defineToolScopes({
  id: "gate",
  tools: {
    echo: "mcp:tools",
    slow: "mcp:tools",
    boom: "mcp:tools",
    spend: "mcp:tools",
    feedback: "mcp:tools",
    shaped: "mcp:tools",
  },
  implies: {
    "mcp:tools": ["mcp:tools"],
    "docs:public": ["docs:public"],
    "docs:private": ["docs:private"],
    skills: ["skills"],
    prompts: ["prompts"],
  },
  resources: {
    "docs://h/public/": "docs:public",
    "docs://h/private/": "docs:private",
    "skill://": "skills",
  },
  prompts: { summarize: "prompts" },
});

const SKILL_MD =
  "---\nname: research\ndescription: How to search, read and cite.\n---\n\nSearch first.\n";

function registerAll(server: McpServer) {
  registerSynthetic(server);
  server.registerResource(
    "public-note",
    "docs://h/public/note",
    { mimeType: "text/plain" },
    async (uri) => ({
      contents: [{ uri: uri.href, text: "public" }],
    }),
  );
  server.registerResource(
    "private-doc",
    new ResourceTemplate("docs://h/private/{id}", { list: undefined }),
    { mimeType: "text/plain" },
    async (uri) => ({ contents: [{ uri: uri.href, text: "secret" }] }),
  );
  server.registerResource("stray", "other://x/y", {}, async (uri) => ({
    contents: [{ uri: uri.href, text: "stray" }],
  }));
  server.registerPrompt("summarize", { description: "s" }, () => ({
    messages: [{ role: "user", content: { type: "text", text: "go" } }],
  }));
  server.registerPrompt("unlisted", { description: "u" }, () => ({
    messages: [{ role: "user", content: { type: "text", text: "no" } }],
  }));
}

const skills = await loadServeSkills([memorySkillFiles({ "research/SKILL.md": SKILL_MD })], {
  log: () => {},
});

const build = (
  scopes: string[],
  profile: ServeProfile,
  over: Parameters<typeof makeService>[0] = {},
) =>
  makeService({
    profile,
    toolScopes: SCOPES,
    credentials: () => ({ name: "app", kind: "bearer", scopes: new Set(scopes) }),
    acceptCredentials: () => ({ bearer: true, oauth: true }),
    registerTools: (server) => registerAll(server),
    skills,
    ...over,
  });

const ERAS = ["2025", "modern"] as const;

async function rpc(
  s: ReturnType<typeof makeService>,
  era: (typeof ERAS)[number],
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const modern = era === "modern";
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: modern
      ? {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        }
      : params,
  };
  const headers: Record<string, string> = { host: "app.example.test" };
  if (modern) {
    headers["mcp-protocol-version"] = MODERN;
    headers["mcp-method"] = method;
    if (name !== undefined) headers["mcp-name"] = name;
  }
  const res = await s.service.handle(mcpRequest(body, { headers }), {});
  if (res === null) throw new Error("no response");
  return (await rpcOf(res)) as never;
}

const ALL = ["mcp:tools", "docs:public", "docs:private", "skills", "prompts"];

for (const profile of [TRANSPORT_EMPTY, TRANSPORT_TEXT, HANDLER_JSON]) {
  for (const era of ERAS) {
    describe(`gate: ${profile.id}, ${era}`, () => {
      test("a caller with every scope lists and reads what is covered; the uncovered resource is removed", async () => {
        const s = build(ALL, profile);
        const list = await rpc(s, era, "resources/list");
        const uris = ((list.result?.resources ?? []) as { uri: string }[]).map((r) => r.uri);
        expect(uris).toContain("docs://h/public/note");
        expect(uris).not.toContain("other://x/y");
        const read = await rpc(
          s,
          era,
          "resources/read",
          { uri: "docs://h/private/7" },
          "docs://h/private/7",
        );
        expect(JSON.stringify(read.result)).toContain("secret");
        expect(
          s.log.lines.some(([e, f]) => e === "serve.resource_unscoped" && f.name === "stray"),
        ).toBe(true);
        const rec = s.records.find((r) => r.tool === "resource:private-doc");
        expect(rec?.ok).toBe(true);
        expect(rec?.args).toEqual({ uri: "docs://h/private/7" });
      });

      test("denied answers exactly like missing, also through a dot-segment", async () => {
        const s = build(["mcp:tools", "docs:public"], profile);
        const missing = await rpc(
          s,
          era,
          "resources/read",
          { uri: "docs://h/public/none" },
          "docs://h/public/none",
        );
        const denied = await rpc(
          s,
          era,
          "resources/read",
          { uri: "docs://h/private/7" },
          "docs://h/private/7",
        );
        const dotted = "docs://h/public/../private/7";
        const sneaky = await rpc(s, era, "resources/read", { uri: dotted }, dotted);
        expect(missing.error?.code).toBeDefined();
        expect(denied.error?.code).toBe(missing.error?.code as number);
        expect(denied.error?.message).toBe(
          missing.error?.message.replace("public/none", "private/7") as string,
        );
        expect(JSON.stringify(sneaky)).not.toContain("secret");
        expect(sneaky.error?.code).toBe(missing.error?.code as number);
        const templates = await rpc(s, era, "resources/templates/list");
        expect(JSON.stringify(templates.result)).not.toContain("docs://h/private");
      });

      test("prompts: the declared one is served with its scope; an undeclared one never is", async () => {
        const s = build(ALL, profile);
        const list = await rpc(s, era, "prompts/list");
        expect(((list.result?.prompts ?? []) as { name: string }[]).map((p) => p.name)).toEqual([
          "summarize",
        ]);
        expect(
          (await rpc(s, era, "prompts/get", { name: "summarize" }, "summarize")).result,
        ).toBeDefined();
        const none = build(["mcp:tools"], profile);
        expect(
          (await rpc(none, era, "prompts/get", { name: "summarize" }, "summarize")).error,
        ).toBeDefined();
      });

      test("skills: listed and read with the scope; without it the extension is not there", async () => {
        const s = build(ALL, profile);
        const list = await rpc(s, era, "skills/list");
        expect(JSON.stringify(list.result)).toContain("skill://research/SKILL.md");
        const md = await rpc(
          s,
          era,
          "resources/read",
          { uri: "skill://research/SKILL.md" },
          "skill://research/SKILL.md",
        );
        expect(JSON.stringify(md.result)).toContain("Search first.");
        const none = build(["mcp:tools"], profile);
        expect((await rpc(none, era, "skills/list")).error).toBeDefined();
        const denied = await rpc(
          none,
          era,
          "resources/read",
          { uri: "skill://research/SKILL.md" },
          "skill://research/SKILL.md",
        );
        expect(JSON.stringify(denied)).not.toContain("Search first.");
      });
    });
  }
}

describe("registration and config", () => {
  test("an unknown method is refused (MethodNotFound) and logged once, however many servers are built", async () => {
    const lines: string[] = [];
    const options = {
      toolScopes: SCOPES,
      caller: { name: "app", kind: "bearer" as const, scopes: new Set(ALL) },
      clock: { now: () => 0, monotonic: () => 0 },
      log: (e: string) => void lines.push(e),
      record: () => {},
      wiring: null,
      ctx: {} as never,
      genericThrow: true,
      classOf: () => "Error",
      timedOut: () => false,
    };
    for (let i = 0; i < 3; i++) {
      const gate = installGate(new McpServer({ name: "t", version: "0" }), options);
      const peek = gate.wrap("custom/peek", async () => ({ peek: true }), false);
      await expect(peek({}, {})).rejects.toThrow("Method not found");
    }
    expect(lines).toEqual(["serve.method_refused"]);
    const gate = installGate(new McpServer({ name: "t", version: "0" }), options);
    const listing = async () => ({ ok: true });
    expect(gate.wrap("tools/list", listing, false)).toBe(listing);
  });

  test("a handler followed by undefined is still gated", async () => {
    const s = build(["mcp:tools"], TRANSPORT_TEXT, {
      skills: undefined,
      registerTools: (server) => {
        registerSynthetic(server);
        server.server.registerCapabilities({ resources: {} });
        const set = server.server.setRequestHandler.bind(server.server) as (
          ...a: unknown[]
        ) => unknown;
        set("resources/read", async () => ({ contents: [{ uri: "x:y", text: "raw" }] }), undefined);
      },
    });
    const r = await rpc(s, "2025", "resources/read", { uri: "docs://h/private/7" });
    expect(r.error?.message).toBe("Resource not found: docs://h/private/7");
  });

  test("a resource prefix must end in / or be a bare scheme", () => {
    const base = { id: "x", tools: {}, implies: { s: ["s"] } };
    expect(() => defineToolScopes({ ...base, resources: { "docs://h/pub": "s" } })).toThrow(
      /ending in "\/"/,
    );
    expect(() => defineToolScopes({ ...base, resources: { "docs://h/pub/": "nope" } })).toThrow(
      /implies does not declare/,
    );
    for (const escaped of ["docs://h/%70ub/", "docs://h/a%2Fb/"]) {
      expect(() => defineToolScopes({ ...base, resources: { [escaped]: "s" } })).toThrow(
        /needless percent-escapes/,
      );
    }
    expect(
      defineToolScopes({ ...base, resources: { "docs://h/my docs/": "s" } }).resources,
    ).toEqual({ "docs://h/my%20docs/": "s" });
    expect(defineToolScopes({ ...base, resources: { "SKILL://": "s" } }).resources).toEqual({
      "skill://": "s",
    });
  });

  test("an SDK diagnostic goes to the log as serve.sdk_warning", async () => {
    const s = makeService({
      profile: TRANSPORT_TEXT,
      registerTools: (server) => {
        server.registerTool("bad name", { inputSchema: z.object({}) }, async () => ({
          content: [],
        }));
      },
    });
    await s.service.handle(
      mcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { token: "good:agent", headers: { host: "app.example.test" } },
      ),
      {},
    );
    const line = s.log.lines.find(([e]) => e === "serve.sdk_warning");
    expect(String(line?.[1].message)).toContain("bad name");
  });

  test("a diagnostic's arguments become one capped text, whatever they are", () => {
    const lines: unknown[] = [];
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    sdkLogger((_, f) => lines.push(f.message)).warn("a", new TypeError("b"), { c: 1 }, loop);
    sdkLogger((_, f) => lines.push(f.message)).warn("x".repeat(600));
    expect(lines).toEqual(['a TypeError: b {"c":1} (unprintable)', "x".repeat(500)]);
  });

  test("resources and prompts must be objects of declared scopes", () => {
    const base = { id: "x", tools: {}, implies: { s: ["s"] } };
    expect(() => defineToolScopes({ ...base, resources: [] as never })).toThrow(
      /resources must be/,
    );
    expect(() => defineToolScopes({ ...base, prompts: { p: "" } })).toThrow(/non-empty string/);
    expect(() => defineToolScopes({ ...base, resources: { "not a url/": "s" } })).toThrow(
      /ending in/,
    );
  });

  test("no resources map: no resource or prompt is served at all", async () => {
    const s = makeService({
      profile: TRANSPORT_TEXT,
      credentials: () => ({ name: "app", kind: "bearer", scopes: new Set(["mcp:tools"]) }),
      acceptCredentials: () => ({ bearer: true, oauth: true }),
      registerTools: (server) => registerAll(server),
    });
    const list = await rpc(s, "2025", "resources/list");
    expect(list.result?.resources ?? []).toEqual([]);
  });

  test("PASS_THROUGH covers every method McpServer installs for tools, resources, prompts and completion", () => {
    const seen: string[] = [];
    const server = new McpServer({ name: "t", version: "0" });
    const set = server.server.setRequestHandler.bind(server.server) as (...a: unknown[]) => unknown;
    server.server.setRequestHandler = ((m: string, ...rest: unknown[]) => {
      seen.push(m);
      return set(m, ...rest);
    }) as never;
    registerAll(server);
    server.registerResource(
      "t",
      new ResourceTemplate("docs://h/public/{x}", { list: undefined, complete: { x: () => [] } }),
      {},
      async (uri) => ({ contents: [{ uri: uri.href, text: "" }] }),
    );
    const gated = ["resources/read", "prompts/get", "skills/get", "resources/directory/read"];
    for (const m of seen)
      expect(PASS_THROUGH.has(m) || gated.includes(m) || m === "tools/call").toBe(true);
  });

  test("cacheHints: a bad method or ttl is refused; a modern tools/list carries the ttl, private", async () => {
    expect(() =>
      build(ALL, TRANSPORT_TEXT, { cacheHints: { "server/discover": { ttlMs: 1 } } as never }),
    ).toThrow(/no method/);
    expect(() =>
      build(ALL, TRANSPORT_TEXT, { cacheHints: { "tools/list": { ttlMs: -1 } } }),
    ).toThrow(/ttlMs/);
    const s = build(ALL, HANDLER_JSON, { cacheHints: { "tools/list": { ttlMs: 300_000 } } });
    const list = await rpc(s, "modern", "tools/list");
    expect(list.result?.ttlMs).toBe(300_000);
    expect(list.result?.cacheScope).toBe("private");
  });

  test("two skill layers with the same folder are refused; distinct ones merge", async () => {
    const a = memorySkillFiles({ "research/SKILL.md": SKILL_MD });
    const b = memorySkillFiles({ "research/SKILL.md": SKILL_MD });
    await expect(loadServeSkills([a, b], { log: () => {} })).rejects.toThrow(/two layers/);
    const c = memorySkillFiles({
      "notes/SKILL.md": "---\nname: notes\ndescription: Notes.\n---\n\nTake notes.\n",
    });
    const merged = await loadServeSkills([a, c], { log: () => {} });
    expect(merged.catalog.entries.map((e) => e.uri)).toEqual([
      "skill://notes/SKILL.md",
      "skill://research/SKILL.md",
    ]);
    expect(mergeSkillFiles([a])).toBe(a);
  });
});

// A caller on a broad prefix must see nothing of a narrower one, through any
// method and any spelling of the URI.
describe("a narrower prefix under a broader one", () => {
  const NESTED = defineToolScopes({
    id: "nested",
    tools: {},
    implies: { staff: ["staff"], hr: ["hr"] },
    resources: {
      "docs://h/": "staff",
      "docs://h/priv/": "hr",
      "skill://": "staff",
      "skill://secret/": "hr",
    },
    prompts: { p: "staff" },
  });
  const skillText = (name: string) =>
    `---\nname: ${name}\ndescription: About ${name}.\n---\n\nUse ${name}.\n`;
  const nested = async (
    scopes: string[],
    profile: ServeProfile = TRANSPORT_TEXT,
    over: Parameters<typeof makeService>[0] = {},
  ) =>
    build(scopes, profile, {
      toolScopes: NESTED,
      skills: await loadServeSkills(
        [
          memorySkillFiles({
            "open/SKILL.md": skillText("open"),
            "secret/SKILL.md": skillText("secret"),
          }),
        ],
        { log: () => {} },
      ),
      registerTools: (server) => {
        const list = async () => ({
          resources: [
            { uri: "docs://h/x", name: "x" },
            { uri: "docs://h/priv/plan", name: "layoffs" },
          ],
        });
        server.registerResource(
          "docs",
          new ResourceTemplate("docs://h/{+path}", { list }),
          {},
          async (uri, { path }) => {
            if (path === "boom") throw new Error("pg: relation secret_table");
            return { contents: [{ uri: uri.href, text: `body of ${path}` }] };
          },
        );
        server.registerPrompt("p", {}, () => {
          throw new TypeError("pg: prompt table");
        });
      },
      ...over,
    });

  for (const era of ERAS) {
    test(`listings and directories show only what the caller may read (${era})`, async () => {
      const staff = await nested(["staff"]);
      const both = await nested(["staff", "hr"]);
      const uris = async (s: typeof staff, method: string, field: string, params = {}) =>
        ((await rpc(s, era, method, params)).result as Record<string, { uri: string }[]>)[
          field
        ]?.map((e) => e.uri);
      expect(await uris(staff, "resources/list", "resources")).toEqual([
        "skill://open/SKILL.md",
        "docs://h/x",
      ]);
      expect(await uris(staff, "skills/list", "skills")).toEqual(["skill://open/SKILL.md"]);
      expect(await uris(both, "resources/list", "resources")).toContain("docs://h/priv/plan");
      expect(await uris(both, "skills/list", "skills")).toContain("skill://secret/SKILL.md");
      expect(
        await uris(both, "resources/directory/read", "resources", { uri: "skill://secret" }),
      ).toEqual(["skill://secret/SKILL.md"]);
    });
  }

  for (const era of ERAS) {
    test(`an app's own handlers and a renamed prompt leak nothing a caller may not read (${era})`, async () => {
      const ref = (type: string, over: object) => ({
        ref: { type: `ref/${type}`, ...over },
        argument: { name: "x", value: "s" },
      });
      const own = (scopes: string[]) =>
        build(scopes, TRANSPORT_TEXT, {
          skills: undefined,
          registerTools: ({ server }) => {
            server.registerCapabilities({ prompts: {}, resources: {}, completions: {} });
            server.setRequestHandler("prompts/list", async () => ({
              prompts: [{ name: "summarize" }, { name: "unlisted" }],
            }));
            server.setRequestHandler("resources/templates/list", async () => ({
              resourceTemplates: [
                { name: "a", uriTemplate: "docs://h/public/{x}" },
                { name: "b", uriTemplate: "docs://h/private/{x}" },
              ],
            }));
            server.setRequestHandler("completion/complete", async () => ({
              completion: { values: ["secret"] },
            }));
          },
        });
      const s = own(["mcp:tools", "docs:public", "prompts"]);
      const prompts = await rpc(s, era, "prompts/list");
      expect(prompts.result?.prompts).toEqual([{ name: "summarize" }]);
      const templates = await rpc(s, era, "resources/templates/list");
      expect(templates.result?.resourceTemplates).toEqual([
        { name: "a", uriTemplate: "docs://h/public/{x}" },
      ]);
      const complete = (params: Record<string, unknown>) =>
        rpc(s, era, "completion/complete", params);
      for (const allowed of [
        ref("prompt", { name: "summarize" }),
        ref("resource", { uri: "docs://h/public/{x}" }),
      ])
        expect((await complete(allowed)).result?.completion).toEqual({ values: ["secret"] });
      expect((await complete(ref("prompt", { name: "unlisted" }))).error).toMatchObject({
        code: -32602,
        message: "Prompt unlisted not found",
      });
      expect(
        (await complete(ref("resource", { uri: "docs://h/private/{x}" }))).error,
      ).toMatchObject({
        code: -32602,
        message: "Resource template docs://h/private/{x} not found",
      });

      const renamed = build(ALL, TRANSPORT_TEXT, {
        registerTools: (server) => {
          server
            .registerPrompt("summarize", {}, () => ({ messages: [] }))
            .update({ name: "unlisted" });
        },
      });
      expect((await rpc(renamed, era, "prompts/list")).result?.prompts).toEqual([]);
    });
  }

  test("a denied skill or directory, with or without the final slash, answers like a missing one", async () => {
    const s = await nested(["staff"]);
    for (const [method, uri, missing] of [
      ["skills/get", "skill://secret/SKILL.md", "skill://absent/SKILL.md"],
      ["resources/directory/read", "skill://secret", "skill://absent"],
    ] as const) {
      const denied = await rpc(s, "2025", method, { uri });
      const absent = await rpc(s, "2025", method, { uri: missing });
      expect(absent.error?.message).toContain(missing);
      expect(JSON.stringify(denied).replaceAll(uri, missing)).toBe(JSON.stringify(absent));
    }
  });

  test("an escaped spelling needs the narrower scope too; an ordinary escape does not", async () => {
    const staff = await nested(["staff"]);
    const both = await nested(["staff", "hr"]);
    const read = async (s: typeof staff, uri: string) => rpc(s, "2025", "resources/read", { uri });
    for (const uri of [
      "docs://h/%70riv/plan",
      "docs://h/%2570riv/plan",
      "docs://h/a%2F..%2Fpriv/plan",
      "docs://h/a%3F%2F..%2F..%2Fpriv/plan",
      `docs://h/%${"25".repeat(20)}70riv/plan`,
    ]) {
      expect((await read(staff, uri)).error?.message).toBe(`Resource not found: ${uri}`);
    }
    expect((await read(both, "docs://h/%70riv/plan")).result).toBeDefined();
    for (const uri of ["docs://h/100%25", "docs://h/a%20b%2Fc", "docs://h/%C3%A9%FF", "docs://h/%"])
      expect((await read(staff, uri)).result).toBeDefined();
  });

  test("a resource or prompt throw is masked under generic, sent under message, recorded either way", async () => {
    for (const toolThrow of ["generic", "message"] as const) {
      const s = await nested(["staff"], { ...TRANSPORT_TEXT, toolThrow });
      const read = await rpc(s, "2025", "resources/read", { uri: "docs://h/boom" });
      const prompt = await rpc(s, "2025", "prompts/get", { name: "p" });
      const generic = toolThrow === "generic";
      expect(read.error?.message).toBe(generic ? "Internal error" : "pg: relation secret_table");
      expect(prompt.error?.message).toBe(generic ? "Internal error" : "pg: prompt table");
      expect(s.records.map((r) => [r.tool, r.stage, r.ok, r.errorMessage])).toEqual([
        ["resource:docs", "handler", false, "pg: relation secret_table"],
        ["prompt:p", "handler", false, "pg: prompt table"],
      ]);
    }
  });

  test("a masked throw nobody records is logged: a listing, and a read with no sink", async () => {
    const s = await nested(
      ["staff"],
      { ...TRANSPORT_TEXT, toolThrow: "generic" },
      {
        usage: null,
        registerTools: (server) => {
          const fail = async () => {
            throw new Error("pg: down");
          };
          server.registerResource(
            "docs",
            new ResourceTemplate("docs://h/{id}", { list: fail }),
            {},
            fail,
          );
        },
      },
    );
    for (const [method, params] of [
      ["resources/list", {}],
      ["resources/read", { uri: "docs://h/1" }],
    ] as const)
      expect((await rpc(s, "2025", method, params)).error?.message).toBe("Internal error");
    expect(s.log.lines.filter(([e]) => e === "serve.request_threw").map(([, f]) => f)).toEqual([
      { method: "resources/list", errorClass: "Error", message: "pg: down" },
      { method: "resource:docs", errorClass: "Error", message: "pg: down" },
    ]);
  });

  test("an app's error class named like a denial is still a handler error", async () => {
    class AccessDenied extends Error {
      override name = "AccessDenied";
    }
    const s = await nested(["staff"], TRANSPORT_TEXT, {
      registerTools: (server) => {
        server.registerResource("docs", "docs://h/1", {}, async () => {
          throw new AccessDenied("upstream");
        });
      },
    });
    await rpc(s, "2025", "resources/read", { uri: "docs://h/1" });
    expect(s.records.map((r) => [r.tool, r.stage])).toEqual([["resource:docs", "handler"]]);
    expect(s.records[0]?.errorClass).not.toBe("ResourceDenied");
  });

  test("an unscoped entry is logged once per service, not once per request", async () => {
    const s = build(ALL, TRANSPORT_TEXT);
    for (let i = 0; i < 3; i++) await rpc(s, "2025", "tools/list");
    const names = s.log.lines.filter(([e]) => e === "serve.resource_unscoped").map(([, f]) => f);
    expect(names).toEqual([
      { kind: "resource", name: "stray" },
      { kind: "prompt", name: "unlisted" },
    ]);
  });
});

describe("skills config", () => {
  test("a catalog no resource scope covers is refused at startup", () => {
    const uncovered = defineToolScopes({ id: "x", tools: {}, implies: {} });
    expect(() => build(ALL, TRANSPORT_TEXT, { toolScopes: uncovered })).toThrow(
      /skills needs a scope for "skill:\/\/"/,
    );
  });

  test("a file beside the skill folders of two layers is no collision", async () => {
    const layer = (name: string, readme: string) =>
      memorySkillFiles({ "README.md": readme, [`${name}/SKILL.md`]: "x" });
    const merged = mergeSkillFiles([layer("a", "first"), layer("b", "second")]);
    expect((await merged.list("")).map((e) => e.name).sort()).toEqual(["README.md", "a", "b"]);
    expect(new TextDecoder().decode(await merged.read("README.md"))).toBe("first");
  });

  const file = memorySkillFiles({ "research/SKILL.md": SKILL_MD });
  test("refuses no layers, a missing logger and a bad ttl; a prefix moves the base URI", async () => {
    const log = () => {};
    await expect(loadServeSkills([], { log })).rejects.toThrow(/layers must not be empty/);
    await expect(loadServeSkills([file], {} as never)).rejects.toThrow(/log must be a function/);
    await expect(loadServeSkills([file], { log, ttlMs: -1 })).rejects.toThrow(/ttlMs/);
    const acme = await loadServeSkills([file], { log, prefix: "acme" });
    expect(acme.baseUri).toBe("skill://acme/");
    expect(acme.catalog.entries.map((e) => e.uri)).toEqual(["skill://acme/research/SKILL.md"]);
  });

  test("an SDK warning while loading goes to the log, and a logger that throws loses only its line", async () => {
    const lines: unknown[] = [];
    const stray = memorySkillFiles({ "research/SKILL.md": SKILL_MD, "notes/skill.md": "stray" });
    const log = (event: string, fields: unknown) => {
      lines.push([event, fields]);
      throw new Error("logger down");
    };
    const loaded = await loadServeSkills([stray], { log });
    expect(loaded.catalog.entries).toHaveLength(1);
    expect(lines).toEqual([
      ["serve.skill_warning", { path: expect.any(String), message: expect.any(String) }],
    ]);
  });

  test("merged layers read from the layer that owns the folder; an unknown folder is refused", async () => {
    const other = memorySkillFiles({ "notes/SKILL.md": "n" });
    const merged = mergeSkillFiles([file, other]);
    expect(new TextDecoder().decode(await merged.read("notes/SKILL.md"))).toBe("n");
    expect((await merged.list("research")).map((e) => e.name)).toEqual(["SKILL.md"]);
    await expect(merged.read("none/SKILL.md")).rejects.toThrow(/no skill folder "none"/);
  });
});

describe("request metadata and extra", () => {
  const wiring = (keepRequestMeta: boolean, keepArgs = true) =>
    ({ keepRequestMeta, keepArgs }) as unknown as UsageWiring;
  const req = (meta: unknown) => ({ params: { _meta: meta } });
  test("kept only when opted in with keepArgs, only the known keys, capped", () => {
    const meta = {
      "io.modelcontextprotocol/aiInvocation": { userIntent: "find x" },
      traceparent: "00-a-b-01",
      other: 1,
    };
    expect(requestMetaOf(req(meta), wiring(false))).toBeUndefined();
    expect(requestMetaOf(req(meta), wiring(true, false))).toBeUndefined();
    expect(requestMetaOf(req(meta), wiring(true))).toEqual({
      "io.modelcontextprotocol/aiInvocation": { userIntent: "find x" },
      traceparent: "00-a-b-01",
    });
    const big = { "io.modelcontextprotocol/aiInvocation": { userIntent: "x".repeat(3000) } };
    expect(requestMetaOf(req(big), wiring(true))).toEqual({ truncated: true });
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(requestMetaOf(req({ tracestate: loop }), wiring(true))).toEqual({ truncated: true });
    expect(requestMetaOf(req({ other: 1 }), wiring(true))).toBeUndefined();
    expect(requestMetaOf({}, wiring(true))).toBeUndefined();
  });
  test("the handler's extra keeps its keys beside requestMeta", () => {
    expect(withSeamExtra({ feedbackId: "f" }, { traceparent: "t" })).toEqual({
      feedbackId: "f",
      requestMeta: { traceparent: "t" },
    });
    expect(withSeamExtra(undefined, undefined)).toBeNull();
    expect(withSeamExtra({ a: 1 }, undefined)).toEqual({ a: 1 });
  });
});

describe("feedback tool", () => {
  test("refuses a store without record and a bad maxChars", () => {
    const server = new McpServer({ name: "t", version: "0" });
    const store = { record: async () => ({ id: "x" }) };
    expect(() => registerFeedbackTool(server, { store: {} as never })).toThrow(/store.record/);
    expect(() => registerFeedbackTool(server, { store, maxChars: 0 })).toThrow(/maxChars/);
  });

  test("stores the report, answers received, and the record keeps its id", async () => {
    const stored: unknown[] = [];
    const s = build(["mcp:tools"], TRANSPORT_TEXT, {
      registerTools: (server) => {
        registerSynthetic(server);
        registerFeedbackTool(server, {
          store: {
            record: async (input) => {
              stored.push(input);
              return { id: "fb-1" };
            },
          },
        });
      },
    });
    const answer = await rpc(s, "2025", "tools/call", {
      name: "feedback",
      arguments: { feedback: "  wrong date\u0000  ", context: "search for x" },
    });
    expect(JSON.stringify(answer.result)).toContain('\\"received\\":true');
    expect(stored).toEqual([
      expect.objectContaining({
        caller: "app",
        feedback: "wrong date",
        agentContext: "search for x",
      }),
    ]);
    const rec = s.records.find((r) => r.tool === "feedback");
    expect(rec?.extra).toEqual({ feedbackId: "fb-1" });
    expect(rec?.resultIds).toEqual(["fb-1"]);
  });

  test("a store that fails answers an error, never received", async () => {
    const s = build(["mcp:tools"], TRANSPORT_TEXT, {
      registerTools: (server) => {
        registerFeedbackTool(server, {
          store: { record: async () => Promise.reject(new Error("db down")) },
        });
      },
    });
    const answer = await rpc(s, "2025", "tools/call", {
      name: "feedback",
      arguments: { feedback: "hi" },
    });
    expect(JSON.stringify(answer)).not.toContain("received");
  });
});

describe("turn budget on a tool with an output schema", () => {
  test("the exhausted answer is an error there, so a validating client accepts it", async () => {
    const s = build(["mcp:tools"], TRANSPORT_EMPTY, {
      limits: {
        ...noLimits(),
        turnBudget: { cap: 1, warnAt: 0, maxTurns: 10, exhausted: () => "budget spent" },
      },
      credentials: () => undefined,
      auth: fakeAuth(),
      registerTools: (server) => {
        server.registerTool(
          "shaped",
          { inputSchema: z.object({}), outputSchema: z.looseObject({ n: z.number() }) },
          async () => ({ content: [{ type: "text", text: "{}" }], structuredContent: { n: 1 } }),
        );
      },
    });
    const call = () =>
      s.service.handle(
        mcpRequest(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "shaped", arguments: {} },
          },
          { token: "good:agent", headers: { host: "app.example.test", "x-turn-id": "t1" } },
        ),
        {},
      );
    await call();
    const second = (await rpcOf((await call()) as Response)) as { result?: { isError?: boolean } };
    expect(second.result?.isError).toBe(true);
  });

  test("an envelope schema gets a normal answer: the budget answer plus an empty envelope", async () => {
    const s = build(["mcp:tools"], TRANSPORT_EMPTY, {
      limits: {
        ...noLimits(),
        turnBudget: { cap: 1, warnAt: 0, maxTurns: 10, exhausted: () => "budget spent" },
      },
      credentials: () => undefined,
      auth: fakeAuth(),
      registerTools: (server) => {
        server.registerTool(
          "enveloped",
          { inputSchema: z.object({}), outputSchema: envelopeOutputSchema() },
          async () => envelopeResult(emptyEnvelope()),
        );
      },
    });
    const call = () =>
      s.service.handle(
        mcpRequest(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "enveloped", arguments: {} },
          },
          { token: "good:agent", headers: { host: "app.example.test", "x-turn-id": "t1" } },
        ),
        {},
      );
    await call();
    const second = (await rpcOf((await call()) as Response)) as {
      result?: {
        isError?: boolean;
        content: { text: string }[];
        structuredContent?: Record<string, unknown>;
      };
    };
    expect(second.result?.isError).toBeUndefined();
    expect(second.result?.structuredContent).toEqual({
      ...emptyEnvelope(),
      turnBudget: { remaining: 0, exhausted: true },
      message: "budget spent",
    });
    expect(JSON.parse(second.result?.content[0]?.text ?? "")).toEqual(
      second.result?.structuredContent,
    );
    // No isError now, so the record's ok=false rests on the refusal's class.
    const refused = s.records.filter((r) => r.errorClass === "TurnBudgetExhausted");
    expect(refused.map((r) => [r.tool, r.ok])).toEqual([["enveloped", false]]);
  });
});
