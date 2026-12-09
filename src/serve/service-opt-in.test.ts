// The 0.17.0 additions to createMcpService: requestId on the exchange's lines
// (profile.logRequestId), resolveScopes after the serving check, and the
// JWKS route's TTL cache (profile.jwksCacheMs). Each is off by default.

import { describe, expect, test } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/server";
import type { RequestContext } from "./call.ts";
import { flush } from "./fakes.test-support.ts";
import type { Limits } from "./limits.ts";
import {
  call,
  fakeAuth,
  makeService,
  mcpRequest,
  noLimits,
  ORIGIN,
  registerSynthetic,
  TRANSPORT_TEXT,
} from "./service.test-support.ts";
import type { McpServiceOptions } from "./service.ts";
import type { ServeProfile } from "./types.ts";

const both = { bearer: true, oauth: true };
const HOST = { host: "app.example.test" };
const WITH_ID: ServeProfile = { ...TRANSPORT_TEXT, logRequestId: true };
const withAuth = (profile: ServeProfile, over: Partial<McpServiceOptions> = {}) => {
  const auth = fakeAuth();
  return { auth, ...makeService({ profile, auth, acceptCredentials: () => both, ...over }) };
};
const echo = (token?: string) =>
  mcpRequest(call("echo", { text: "x" }), {
    ...(token === undefined ? {} : { token }),
    headers: HOST,
  });
const lineOf = (lines: [string, Record<string, unknown>][], event: string) =>
  lines.find(([e]) => e === event)?.[1];

describe("profile.logRequestId", () => {
  test("absent: no line carries requestId", async () => {
    const { service, log } = withAuth(TRANSPORT_TEXT);
    await service.handle(echo("good:u"), {});
    await service.handle(echo(), {});
    expect(log.lines.some(([, f]) => "requestId" in f)).toBe(false);
  });

  test("on: serve.request carries the id the tools see as ctx.requestId", async () => {
    const seen: string[] = [];
    const registerTools = (server: McpServer, ctx: RequestContext) => {
      seen.push(ctx.requestId);
      registerSynthetic(server);
    };
    const { service, log } = withAuth(WITH_ID, { registerTools });
    expect((await service.handle(echo("good:u"), {}))?.status).toBe(200);
    expect(seen).toEqual(["req-1"]);
    expect(lineOf(log.lines, "serve.request")).toMatchObject({ caller: "u", requestId: "req-1" });
  });

  test("on: a refusal's line carries one too", async () => {
    const { service, log } = withAuth(WITH_ID);
    expect((await service.handle(echo(), {}))?.status).toBe(401);
    expect(lineOf(log.lines, "serve.unauthorized")).toMatchObject({ requestId: "req-1" });
    await service.handle(echo("throw"), {});
    expect(lineOf(log.lines, "serve.auth_threw")).toMatchObject({ requestId: "req-2" });
    const get = await service.handle(
      new Request(`${ORIGIN}/mcp`, { method: "GET", headers: HOST }),
      {},
    );
    expect(get?.status).toBe(401);
    expect(lineOf(log.lines, "serve.request")).toMatchObject({ status: 401, requestId: "req-3" });
  });

  test("on: serve.request_failed and serve.bad_request carry it", async () => {
    const failing = withAuth(WITH_ID, {
      hooks: {
        aroundRequest: async () => {
          throw new RangeError("hook broke");
        },
      },
    });
    expect((await failing.service.handle(echo("good:u"), {}))?.status).toBe(500);
    expect(lineOf(failing.log.lines, "serve.request_failed")).toMatchObject({
      requestId: "req-1",
      reason: "threw",
    });
    const bad = withAuth(WITH_ID);
    const res = await bad.service.handle(
      mcpRequest("{nope", { token: "good:u", headers: HOST, raw: true }),
      {},
    );
    expect(res?.status).toBe(400);
    expect(lineOf(bad.log.lines, "serve.bad_request")).toMatchObject({ requestId: "req-1" });
  });

  test("anything but a boolean is refused at build", () => {
    expect(() =>
      makeService({ profile: { ...TRANSPORT_TEXT, logRequestId: "yes" as never } }),
    ).toThrow(/logRequestId must be a boolean/);
  });
});

describe("resolveScopes runs after the serving check", () => {
  test("a serving 429 costs no resolve, and the same lines are written", async () => {
    let resolved = 0;
    const limits: Limits = {
      ...noLimits(),
      serving: { capacity: 1, refillPerSecond: 0.001, maxKeys: 10 },
    };
    const { service, log } = withAuth(TRANSPORT_TEXT, {
      limits,
      resolveScopes: async () => {
        resolved++;
        return ["profile"];
      },
    });
    expect((await service.handle(echo("good:u"), {}))?.status).toBe(200);
    expect((await service.handle(echo("good:u"), {}))?.status).toBe(429);
    expect(resolved).toBe(1);
    expect(lineOf(log.lines, "serve.rate_limited")).toMatchObject({
      bucket: "serving",
      caller: "u",
    });
  });
});

describe("profile.jwksCacheMs", () => {
  const JWKS = `${ORIGIN}/api/auth/jwks`;
  const KEYS = '{"keys":[{"kid":"k1"}]}';

  /** A service whose auth layer answers each JWKS read with the next of `answers`. */
  function jwksService(jwksCacheMs: number | undefined, answers: (() => Promise<Response>)[]) {
    const auth = fakeAuth();
    let reads = 0;
    auth.handle = async () => {
      const next = answers[Math.min(reads, answers.length - 1)];
      reads++;
      if (next === undefined) throw new Error("no answer");
      return next();
    };
    const profile: ServeProfile =
      jwksCacheMs === undefined ? TRANSPORT_TEXT : { ...TRANSPORT_TEXT, jwksCacheMs };
    const built = makeService({ profile, auth, acceptCredentials: () => both });
    return { ...built, reads: () => reads };
  }
  const ok = async () =>
    new Response(KEYS, { status: 200, headers: { "content-type": "application/json" } });
  const get = (s: { handle: (r: Request, i: object) => Promise<Response | null> }) =>
    s.handle(new Request(JWKS), {}) as Promise<Response>;

  test("absent: every hit reaches the auth layer, headers untouched", async () => {
    const { service, reads } = jwksService(undefined, [ok]);
    const a = await get(service);
    await get(service);
    expect(reads()).toBe(2);
    expect(a.headers.get("cache-control")).toBeNull();
  });

  test("on: one read per TTL, each answer with Cache-Control and its own log line", async () => {
    const { service, reads, time, log } = jwksService(60_000, [ok]);
    const a = await get(service);
    time.advance(59_999);
    const b = await get(service);
    expect(reads()).toBe(1);
    for (const res of [a, b]) {
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=60");
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.text()).toBe(KEYS);
    }
    time.advance(1);
    await get(service);
    expect(reads()).toBe(2);
    expect(log.lines.filter(([e]) => e === "serve.auth_request")).toHaveLength(3);
  });

  test("concurrent misses share one read", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { service, reads } = jwksService(1_000, [
      async () => {
        await gate;
        return ok();
      },
    ]);
    const pending = [get(service), get(service), get(service)];
    await flush();
    release();
    const answers = await Promise.all(pending);
    expect(reads()).toBe(1);
    for (const res of answers) expect(await res.text()).toBe(KEYS);
  });

  test("a failed read is not kept: a non-200, a throw, a cookie", async () => {
    const { service, reads } = jwksService(60_000, [
      async () => new Response("down", { status: 503 }),
      async () => {
        throw new Error("store down");
      },
      async () => new Response(KEYS, { status: 200, headers: { "set-cookie": "a=b" } }),
      ok,
    ]);
    const first = await get(service);
    expect(first.status).toBe(503);
    expect(first.headers.get("cache-control")).toBeNull();
    expect((await get(service)).status).toBe(500); // serve.uncaught's 500
    const cookie = await get(service);
    expect(cookie.headers.get("cache-control")).toBeNull();
    await get(service);
    await get(service);
    expect(reads()).toBe(4);
  });

  test("only GET is cached", async () => {
    const { service, reads } = jwksService(60_000, [ok]);
    await service.handle(new Request(JWKS, { method: "HEAD" }), {});
    await service.handle(new Request(JWKS, { method: "HEAD" }), {});
    expect(reads()).toBe(2);
  });

  test("anything but an integer >= 0 is refused at build", () => {
    for (const bad of [-1, 1.5, Number.NaN, "60"]) {
      expect(() =>
        makeService({ profile: { ...TRANSPORT_TEXT, jwksCacheMs: bad as number } }),
      ).toThrow(/jwksCacheMs must be an integer >= 0/);
    }
  });
});
