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
  TRANSPORT_EMPTY,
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

  test("on: the request path's serve.rate_limited and serve.host_refused carry it", async () => {
    const limits: Limits = {
      ...noLimits(),
      refusal: { capacity: 1, refillPerSecond: 0.001, maxKeys: 10 },
      serving: { capacity: 1, refillPerSecond: 0.001, maxKeys: 10 },
    };
    const { service, log, time } = withAuth(WITH_ID, { limits });
    expect((await service.handle(echo("good:u"), {}))?.status).toBe(200); // req-1
    expect((await service.handle(echo("good:u"), {}))?.status).toBe(429); // req-2
    expect(lineOf(log.lines, "serve.rate_limited")).toMatchObject({
      bucket: "serving",
      requestId: "req-2",
    });
    expect((await service.handle(echo(), {}))?.status).toBe(401); // req-3 spends the refusal token
    time.advance(2_000); // past the rate_limited log throttle
    expect((await service.handle(echo(), {}))?.status).toBe(429); // req-4
    expect(log.lines.filter(([e]) => e === "serve.rate_limited").at(-1)?.[1]).toMatchObject({
      bucket: "refusal",
      requestId: "req-4",
    });
    const wrongHost = mcpRequest(call("echo", { text: "x" }), { headers: { host: "evil.test" } });
    expect((await service.handle(wrongHost, {}))?.status).toBe(404); // req-5
    expect(lineOf(log.lines, "serve.host_refused")).toMatchObject({ requestId: "req-5" });
  });

  test("on: serve.scope_resolve_failed and serve.delegated_header_ignored carry it", async () => {
    const { service, log } = withAuth(WITH_ID, {
      resolveScopes: async () => {
        throw new SyntaxError("lookup failed");
      },
    });
    expect((await service.handle(echo("good:u"), {}))?.status).toBe(200);
    expect(lineOf(log.lines, "serve.scope_resolve_failed")).toEqual({
      caller: "u",
      requestId: "req-1",
      errorClass: "SyntaxError",
    });
    const delegating = withAuth({ ...TRANSPORT_EMPTY, logRequestId: true });
    await delegating.service.handle(
      mcpRequest(call("echo", { text: "x" }), {
        token: "good:agent",
        headers: { "x-on-behalf-of": "User ABC" },
      }),
      {},
    );
    expect(lineOf(delegating.log.lines, "serve.delegated_header_ignored")).toEqual({
      caller: "agent",
      requestId: "req-1",
      header: "x-on-behalf-of",
      reason: "malformed",
    });
  });

  test("off: those lines carry no requestId", async () => {
    const limits: Limits = {
      ...noLimits(),
      serving: { capacity: 1, refillPerSecond: 0.001, maxKeys: 10 },
    };
    const { service, log } = withAuth(TRANSPORT_TEXT, { limits });
    await service.handle(echo("good:u"), {});
    await service.handle(echo("good:u"), {});
    await service.handle(
      mcpRequest(call("echo", { text: "x" }), { headers: { host: "evil.test" } }),
      {},
    );
    expect(lineOf(log.lines, "serve.rate_limited")).toBeDefined();
    expect(lineOf(log.lines, "serve.host_refused")).toBeDefined();
    expect(log.lines.some(([, f]) => "requestId" in f)).toBe(false);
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

  test("on: one read per TTL, each answer with the TTL left and its own log line", async () => {
    const { service, reads, time, log } = jwksService(60_000, [ok]);
    const a = await get(service);
    time.advance(30_500);
    const b = await get(service);
    time.advance(29_499);
    const c = await get(service);
    expect(reads()).toBe(1);
    for (const [res, maxAge] of [
      [a, 60],
      [b, 29],
      [c, 0],
    ] as const) {
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(`public, max-age=${maxAge}`);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.text()).toBe(KEYS);
    }
    time.advance(1);
    const d = await get(service);
    expect(reads()).toBe(2);
    expect(d.headers.get("cache-control")).toBe("public, max-age=60");
    expect(log.lines.filter(([e]) => e === "serve.auth_request")).toHaveLength(4);
  });

  test("a TTL under a second sends max-age=0", async () => {
    const { service } = jwksService(999, [ok]);
    expect((await get(service)).headers.get("cache-control")).toBe("public, max-age=0");
  });

  test("a hit served from the kept answer logs cached: true; a miss and the cache off do not", async () => {
    const on = jwksService(60_000, [ok]);
    await get(on.service);
    await get(on.service);
    expect(
      on.log.lines.filter(([e]) => e === "serve.auth_request").map(([, f]) => f.cached),
    ).toEqual([undefined, true]);
    const off = jwksService(undefined, [ok]);
    await get(off.service);
    await get(off.service);
    expect(off.log.lines.some(([, f]) => "cached" in f)).toBe(false);
  });

  test("the shared read carries none of the caller's headers", async () => {
    const auth = fakeAuth();
    const seen: Request[] = [];
    auth.handle = async (r: Request) => {
      seen.push(r);
      return ok();
    };
    const { service } = makeService({
      profile: { ...TRANSPORT_TEXT, jwksCacheMs: 60_000 },
      auth,
      acceptCredentials: () => both,
    });
    const caller = new Request(JWKS, {
      headers: {
        "if-none-match": '"v1"',
        cookie: "session=s",
        origin: "https://other.example.test",
        "accept-encoding": "br",
      },
    });
    expect((await service.handle(caller, {}))?.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe(JWKS);
    expect([...(seen[0]?.headers.entries() ?? [])]).toEqual([["accept", "application/json"]]);
  });

  test("a Set-Cookie is never replayed, and an answer varying on origin is not kept", async () => {
    const { service, reads } = jwksService(60_000, [
      async () => new Response(KEYS, { status: 200, headers: { "set-cookie": "a=b" } }),
      async () => new Response(KEYS, { status: 200, headers: { vary: "Accept, Origin" } }),
      ok,
    ]);
    const cookie = await get(service);
    expect(cookie.headers.get("set-cookie")).toBeNull();
    expect(cookie.headers.get("cache-control")).toBeNull();
    const varied = await get(service);
    expect(varied.headers.get("cache-control")).toBeNull();
    await get(service);
    await get(service);
    expect(reads()).toBe(3);
  });

  test("a tiny TTL still joins a read in flight for 1 s", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { service, reads, time } = jwksService(1, [
      async () => {
        await gate;
        return ok();
      },
      ok,
    ]);
    const first = get(service);
    await flush();
    time.advance(999);
    const second = get(service);
    await flush();
    expect(reads()).toBe(1);
    release();
    await Promise.all([first, second]);
  });

  test("a read hung past min(TTL, 10 s) is not joined: the next miss reads afresh", async () => {
    const hung = new Promise<Response>(() => {});
    const { service, reads, time, log } = jwksService(60_000, [() => hung, ok]);
    void get(service); // hangs with its read
    await flush();
    time.advance(9_999);
    void get(service); // still joins
    await flush();
    expect(reads()).toBe(1);
    time.advance(1);
    const fresh = await get(service);
    expect(reads()).toBe(2);
    expect(await fresh.text()).toBe(KEYS);
    expect(lineOf(log.lines, "serve.jwks_read_abandoned")).toEqual({
      pathname: "/api/auth/jwks",
      ageMs: 10_000,
    });
    await get(service); // the fresh read is the kept one
    expect(reads()).toBe(2);
  });

  test("the shared read does not carry the first caller's abort signal", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const auth = fakeAuth();
    let reads = 0;
    auth.handle = async (r: Request) => {
      reads++;
      await gate;
      if (r.signal.aborted) throw new DOMException("aborted", "AbortError");
      return ok();
    };
    const { service } = makeService({
      profile: { ...TRANSPORT_TEXT, jwksCacheMs: 60_000 },
      auth,
      acceptCredentials: () => both,
    });
    const abort = new AbortController();
    const first = service.handle(new Request(JWKS, { signal: abort.signal }), {});
    const second = get(service);
    await flush();
    abort.abort();
    release();
    expect((await first)?.status).toBe(200);
    expect((await second).status).toBe(200);
    expect(reads).toBe(1);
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
