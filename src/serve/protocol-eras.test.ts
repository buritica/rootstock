// Protocol-era conformance: every serve entry answers a 2025-era request and
// a 2026-07-28 request. The transport entry keeps its own (2025) path for a
// request without the per-request envelope, so its answers stay
// byte-for-byte, and hands an envelope request to the SDK's modern handler.

import { describe, expect, test } from "bun:test";
import { signal, until } from "./fakes.test-support.ts";
import {
  call,
  fakeAuth,
  HANDLER_JSON,
  makeService,
  mcpRequest,
  rpcOf,
  snapshot,
  TRANSPORT_EMPTY,
  TRANSPORT_TEXT,
} from "./service.test-support.ts";
import type { ServeProfile } from "./types.ts";

const HOST = { host: "app.example.test" };
const MODERN = "2026-07-28";
const both = { bearer: true, oauth: true };
const withAuth = (profile: ServeProfile, slow?: () => Promise<void>) =>
  makeService({
    profile,
    auth: fakeAuth(),
    acceptCredentials: () => both,
    ...(slow ? { slow } : {}),
  });

const envelope = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const modern = (method: string, params: Record<string, unknown> = {}, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params: { ...params, _meta: envelope },
});
const modernHeaders = (method: string, extra: Record<string, string> = {}) => ({
  ...HOST,
  "mcp-protocol-version": MODERN,
  "mcp-method": method,
  ...extra,
});

type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string } };

for (const profile of [TRANSPORT_EMPTY, TRANSPORT_TEXT, HANDLER_JSON]) {
  describe(`protocol eras: ${profile.id}`, () => {
    test("2025-era: tools/call is served", async () => {
      const { service, records } = withAuth(profile);
      const res = (await service.handle(
        mcpRequest(call("echo", { text: "old" }), {
          token: "good:u",
          headers: { ...HOST, "mcp-protocol-version": "2025-11-25" },
        }),
        {},
      )) as Response;
      expect(res.status).toBe(200);
      const rpc = (await rpcOf(res)) as Rpc;
      expect(rpc.error).toBeUndefined();
      expect(JSON.stringify(rpc.result)).toContain("old");
      expect(records).toHaveLength(1);
    });

    test(`${MODERN}: tools/list is served`, async () => {
      const { service } = withAuth(profile);
      const res = (await service.handle(
        mcpRequest(modern("tools/list"), { token: "good:u", headers: modernHeaders("tools/list") }),
        {},
      )) as Response;
      expect(res.status).toBe(200);
      const rpc = (await rpcOf(res)) as Rpc;
      expect(rpc.error).toBeUndefined();
      expect((rpc.result?.tools as { name: string }[] | undefined)?.map((t) => t.name)).toEqual([
        "echo",
        "slow",
        "boom",
      ]);
    });

    test(`${MODERN}: tools/call is served and recorded`, async () => {
      const { service, records } = withAuth(profile);
      const res = (await service.handle(
        mcpRequest(modern("tools/call", { name: "echo", arguments: { text: "new" } }), {
          token: "good:u",
          headers: modernHeaders("tools/call", { "mcp-name": "echo" }),
        }),
        {},
      )) as Response;
      expect(res.status).toBe(200);
      const rpc = (await rpcOf(res)) as Rpc;
      expect(rpc.error).toBeUndefined();
      expect(JSON.stringify(rpc.result)).toContain("new");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ tool: "echo", ok: true });
    });

    test(`${MODERN}: served with an Accept of application/json alone`, async () => {
      const { service } = withAuth(profile);
      const res = (await service.handle(
        mcpRequest(modern("tools/list"), {
          token: "good:u",
          headers: modernHeaders("tools/list", { accept: "application/json" }),
        }),
        {},
      )) as Response;
      expect(res.status).toBe(200);
      expect(((await rpcOf(res)) as Rpc).error).toBeUndefined();
    });
  });
}

describe("protocol eras: the transport entry's 2025-era answers do not move", () => {
  test("a 2025-era request without the streamable Accept is still a 406", async () => {
    const { service } = withAuth(TRANSPORT_TEXT);
    const res = await service.handle(
      mcpRequest(call("echo", { text: "x" }), {
        token: "good:u",
        headers: { ...HOST, accept: "application/json" },
      }),
      {},
    );
    expect((await snapshot(res))?.status).toBe(406);
  });

  test("an envelope request whose header names a 2025 revision is still a 406 without the Accept", async () => {
    const { service } = withAuth(TRANSPORT_TEXT);
    const res = await service.handle(
      mcpRequest(modern("tools/list"), {
        token: "good:u",
        headers: { ...HOST, accept: "application/json", "mcp-protocol-version": "2025-11-25" },
      }),
      {},
    );
    expect((await snapshot(res))?.status).toBe(406);
  });

  test("an unknown pre-2026 header keeps the pre-body Accept check (406 before 415)", async () => {
    const { service } = withAuth(TRANSPORT_TEXT);
    const res = await service.handle(
      mcpRequest(call("echo", { text: "x" }), {
        token: "good:u",
        headers: {
          ...HOST,
          accept: "application/json",
          "content-type": "text/plain",
          "mcp-protocol-version": "1999-01-01",
        },
      }),
      {},
    );
    expect((await snapshot(res))?.status).toBe(406);
  });

  test("a modern header on a claim-less body gets the SDK's missing-envelope 400", async () => {
    const { service } = withAuth(TRANSPORT_TEXT);
    const res = await service.handle(
      mcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        {
          token: "good:u",
          headers: modernHeaders("tools/list", { accept: "application/json" }),
        },
      ),
      {},
    );
    const snap = await snapshot(res);
    expect(snap?.status).toBe(400);
    expect(JSON.parse(snap?.body ?? "")).toMatchObject({ error: { code: -32602 } });
  });
});

describe("protocol eras: the transport entry's modern leg", () => {
  test("keeps the deadline: expiry answers bodies.internal and the tool records DeadlineExceeded", async () => {
    const gate = signal();
    const started = signal();
    const { service, time, records } = withAuth(TRANSPORT_EMPTY, () => {
      started.resolve();
      return gate.promise;
    });
    const pending = service.handle(
      mcpRequest(modern("tools/call", { name: "slow" }), {
        token: "good:u",
        headers: modernHeaders("tools/call", { "mcp-name": "slow" }),
      }),
      {},
    );
    await started.promise;
    time.advance(1_000);
    expect(await snapshot((await pending) ?? null)).toEqual({ status: 500, headers: [], body: "" });
    gate.resolve();
    await until(() => records.length > 0);
    expect(records[0]).toMatchObject({ tool: "slow", ok: false, errorClass: "DeadlineExceeded" });
  });

  for (const profile of [TRANSPORT_EMPTY, TRANSPORT_TEXT]) {
    test(`${profile.id}: unknownTool and toolThrow hold on the modern leg`, async () => {
      const { service } = withAuth(profile);
      const send = async (name: string) =>
        (await rpcOf(
          (await service.handle(
            mcpRequest(modern("tools/call", { name, arguments: {} }), {
              token: "good:u",
              headers: modernHeaders("tools/call", { "mcp-name": name }),
            }),
            {},
          )) as Response,
        )) as Rpc;
      const unknown = await send("nope");
      if (profile.unknownTool === "protocolError") {
        expect(unknown.error).toEqual({ code: -32602, message: "Tool nope not found" });
      } else {
        expect(unknown.result).toMatchObject({
          content: [{ type: "text", text: "Tool nope not found" }],
          isError: true,
        });
      }
      expect((await send("boom")).result).toMatchObject({
        content: [{ type: "text", text: "kaboom" }],
        isError: true,
      });
    });
  }

  test("a modern batch gets the SDK's refusal, logged as the rejection", async () => {
    const { service, log } = withAuth(TRANSPORT_TEXT);
    const res = (await service.handle(
      mcpRequest([modern("tools/list")], { token: "good:u", headers: modernHeaders("tools/list") }),
      {},
    )) as Response;
    expect(res.status).toBe(400);
    const line = log.lines.find(([e]) => e === "serve.request")?.[1] as { rejection?: string };
    expect(line.rejection).toContain("batches may not contain");
  });

  test("an envelope naming a revision the SDK does not serve gets the SDK's answer, not a 406", async () => {
    const { service } = withAuth(TRANSPORT_TEXT);
    const body = {
      ...modern("tools/list"),
      params: { _meta: { ...envelope, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
    };
    const res = (await service.handle(
      mcpRequest(body, {
        token: "good:u",
        headers: { ...modernHeaders("tools/list"), "mcp-protocol-version": "2099-01-01" },
      }),
      {},
    )) as Response;
    expect(res.status).not.toBe(406);
    expect(res.status).not.toBe(200);
    expect(JSON.stringify(await rpcOf(res))).toContain("2026-07-28");
  });
});
