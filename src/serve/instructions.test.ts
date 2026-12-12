// Server instructions: returned from initialize and from server/discover, on
// every entry, and never at the cost of the request.

import { describe, expect, test } from "bun:test";
import { answerContract, contractHeader, contractInstructions } from "../tools/index.ts";
import {
  call,
  HANDLER_JSON,
  makeService,
  mcpRequest,
  rpcOf,
  TRANSPORT_EMPTY,
  TRANSPORT_TEXT,
} from "./service.test-support.ts";
import { eventSeverity } from "./severity.ts";
import type { ServeProfile } from "./types.ts";

const MODERN = "2026-07-28";
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
};
const discover = {
  jsonrpc: "2.0",
  id: 1,
  method: "server/discover",
  params: {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
};
const ERAS = [
  { name: "initialize", body: initialize, headers: {} },
  {
    name: "server/discover",
    body: discover,
    headers: { "mcp-protocol-version": MODERN, "mcp-method": "server/discover" },
  },
] as const;

type Over = Parameters<typeof makeService>[0];
const build = (over: Over, profile: ServeProfile = TRANSPORT_TEXT) =>
  makeService({
    profile,
    credentials: () => ({ name: "app", kind: "bearer", scopes: new Set(["mcp:tools"]) }),
    acceptCredentials: () => ({ bearer: true, oauth: true }),
    ...over,
  });
async function ask(
  { service }: ReturnType<typeof makeService>,
  body: object,
  headers: Record<string, string> = {},
): Promise<{ instructions?: string; serverInfo?: object }> {
  const res = await service.handle(
    mcpRequest(body, { headers: { host: "app.example.test", ...headers } }),
    {},
  );
  expect(res?.status).toBe(200);
  const rpc = (await rpcOf(res as Response)) as { result?: Awaited<ReturnType<typeof ask>> };
  if (!rpc.result) throw new Error(`no result: ${JSON.stringify(rpc)}`);
  return rpc.result;
}

for (const profile of [TRANSPORT_EMPTY, TRANSPORT_TEXT, HANDLER_JSON]) {
  for (const era of ERAS) {
    describe(`instructions: ${profile.id}, ${era.name}`, () => {
      test("a string is returned; absent, the result has no such key", async () => {
        const set = build({ instructions: "Answer first." }, profile);
        expect((await ask(set, era.body, era.headers)).instructions).toBe("Answer first.");
        expect(await ask(build({}, profile), era.body, era.headers)).not.toHaveProperty(
          "instructions",
        );
      });

      test("a caller that declares the contract gets none, any other gets the text", async () => {
        const s = build({ instructions: contractInstructions({ prefix: "lib" }) }, profile);
        const { text, version } = answerContract({ prefix: "lib" });
        expect((await ask(s, era.body, era.headers)).instructions).toBe(text);
        expect(
          await ask(s, era.body, { ...era.headers, [contractHeader("lib")]: version }),
        ).not.toHaveProperty("instructions");
        expect(s.log.lines.map(([e]) => e)).not.toContain("serve.instructions_failed");
      });
    });
  }
}

describe("instructions at build", () => {
  test("a string over the limit is refused, naming both numbers; the limit counts UTF-8 bytes", () => {
    expect(() => build({ instructions: "x".repeat(3_900) })).not.toThrow();
    expect(() => build({ instructions: "x".repeat(3_901) })).toThrow(
      "instructions is 3901 bytes, more than maxInstructionBytes (3900)",
    );
    expect(() => build({ instructions: "éé", maxInstructionBytes: 3 })).toThrow(/4 bytes.*\(3\)/);
    expect(() => build({ instructions: "éé", maxInstructionBytes: 4 })).not.toThrow();
  });

  test("a bad limit and a value of another type are refused", () => {
    for (const maxInstructionBytes of [0, -1, 1.5, Number.NaN])
      expect(() => build({ maxInstructionBytes })).toThrow(
        /maxInstructionBytes must be an integer/,
      );
    expect(() => build({ instructions: 7 as never })).toThrow(/a string or a function/);
  });
});

describe("a function's result", () => {
  const failures: [string, () => string | Promise<string>, Record<string, string | number>][] = [
    ["too long", () => "x".repeat(11), { reason: "too-large", bytes: 11, maxBytes: 10 }],
    [
      "a throw",
      () => {
        throw new RangeError("no");
      },
      { reason: "threw", errorClass: "RangeError" },
    ],
    ["a promise", async () => "late", { reason: "not-a-string" }],
    [
      "a promise that rejects",
      async () => {
        throw new Error("no");
      },
      { reason: "not-a-string" },
    ],
  ];
  for (const [name, instructions, line] of failures) {
    test(`${name} is not sent, is logged as an error, and the request is served`, async () => {
      const s = build({
        instructions: instructions as () => string,
        maxInstructionBytes: 10,
        profile: { ...TRANSPORT_TEXT, logRequestId: true },
      });
      const result = await ask(s, initialize);
      expect(result).not.toHaveProperty("instructions");
      expect(result.serverInfo).toBeDefined();
      const lines = s.log.lines.filter(([e]) => e === "serve.instructions_failed");
      expect(lines).toHaveLength(1);
      expect(lines[0]?.[1]).toMatchObject({ caller: "app", requestId: "req-1", ...line });
      expect(eventSeverity("serve.instructions_failed")).toBe("error");
    });
  }

  test("undefined sends none and logs nothing", async () => {
    const s = build({ instructions: () => undefined });
    expect(await ask(s, initialize)).not.toHaveProperty("instructions");
    expect(s.log.lines.map(([e]) => e)).not.toContain("serve.instructions_failed");
  });

  test("it runs only for the requests that carry instructions, with the caller's headers", async () => {
    const seen: (string | null)[] = [];
    const s = build({
      instructions: ({ headers }) => {
        seen.push(headers.get("x-team"));
        return "ok";
      },
    });
    await ask(s, call("echo", { text: "a" }), { "x-team": "tools" });
    await ask(s, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-team": "list" });
    expect(seen).toEqual([]);
    await ask(s, initialize, { "x-team": "init" });
    expect(seen).toEqual(["init"]);
  });

  test("a refused caller is told nothing: it runs past auth", async () => {
    let calls = 0;
    const s = build({
      credentials: () => undefined,
      instructions: () => {
        calls++;
        return "ok";
      },
    });
    const res = await s.service.handle(
      mcpRequest(initialize, { headers: { host: "app.example.test" } }),
      {},
    );
    expect(res?.status).toBe(401);
    expect(calls).toBe(0);
  });
});
