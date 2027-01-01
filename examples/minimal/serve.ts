// The example's MCP service: rootstock's `serve` with the pack registered.
// Local callers only (a trusted caller in the same process), no OAuth:
// the example proves the tools, not the sign-in.
import {
  type CallRecord,
  createMcpService,
  defineToolScopes,
  type McpService,
  type ServeProfile,
} from "../../src/serve/index.ts";
import {
  contractInstructions,
  type PackDeps,
  type PackOptions,
  TOOL_NAMES,
} from "../../src/tools/index.ts";
import { CONTRACT, registerTools, TOOL_PREFIX } from "./app.ts";

const PROFILE: ServeProfile = {
  id: "minimal",
  mcpPath: "/mcp",
  methods: { get: "405-first", other: "auth-then-entry" },
  passUnknown: false,
  authPrefixes: { api: [], wellKnown: [] },
  entry: { kind: "transport", json: true },
  bodyLimit: { oauth: 65_536, bearer: 65_536, local: 65_536, none: 65_536 },
  deadlineMs: 10_000,
  unknownTool: "isError",
  toolThrow: "generic",
  requireCaller: true,
  oauthScopes: [],
  hostCheck: false,
  delegated: false,
  clientIpHeader: null,
  bodies: {
    unauthorizedNoSub: "jsonrpc-401",
    jwksFailure: "jsonrpc-500",
    notFound: "json-not-found",
    internal: "json-500",
    tooLarge: "jsonrpc-413",
    parseError: "jsonrpc-400",
  },
  logNames: {},
  shutdown: { drainMs: 200, forceMs: 50, poolEndTimeoutS: 1, flushMs: 50 },
};

export function minimalService(
  deps: PackDeps,
  records: CallRecord[],
  extend?: PackOptions["extend"],
): McpService {
  const clock = { now: () => Date.now(), monotonic: () => performance.now() };
  let n = 0;
  return createMcpService({
    profile: PROFILE,
    serverInfo: { name: "minimal", version: "0.0.0" },
    instructions: contractInstructions(CONTRACT),
    registerTools: (server) => {
      registerTools(server, deps, extend);
    },
    credentials: () => ({ name: "local", kind: "local", scopes: new Set(["read"]) }),
    toolScopes: defineToolScopes({
      id: "minimal",
      tools: Object.fromEntries(TOOL_NAMES.map((t) => [`${TOOL_PREFIX}_${t}`, "read"])),
      implies: { read: ["read"] },
    }),
    limits: {
      refusal: null,
      serving: null,
      perTool: {},
      concurrency: {},
      turnBudget: null,
      logIntervalMs: 1_000,
    },
    usage: {
      sinks: [{ record: (r) => records.push(r), idle: async () => {} }],
      keepArgs: true,
      keepOutput: false,
      price: () => ({ costUsd: null, costNote: "unpriced" }),
      errorClassOf: (err) => (err instanceof Error ? err.name : "error"),
      spend: null,
      serverSha: null,
    },
    hooks: {},
    clock,
    timers: {
      set: (ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
    },
    randomId: () => `call-${++n}`,
    log: () => {},
  });
}

/** One JSON-RPC tool call through the service, as an MCP client sends it. */
export async function callTool(
  service: McpService,
  name: string,
  args: unknown,
): Promise<Record<string, unknown>> {
  const res = await service.handle(
    new Request("http://minimal.example.test/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {},
  );
  if (!res) throw new Error("the service did not answer");
  return (await res.json()) as Record<string, unknown>;
}
