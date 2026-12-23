// defineAuth's verify (Better Auth's requireMcpAuth) against an auth server
// whose own <baseURL>/jwks refuses the connection, resets it, answers an HTTP
// error, or never answers. From Better Auth 1.7.30 (the dev pin) the verifier
// reads the signing keys in process when no jwksUrl is given, so a token the
// instance signed verifies without fetching /jwks at all: none of these
// reaches serve's JWKS classifier. Up to 1.7.29 the same requests threw
// "JWKS fetch failed" or jose's JWKSTimeout, which serve answers with
// bodies.jwksFailure; the fake auth layer's hand-made copies keep that
// classifier covered for consumers still on those versions.

import { afterAll, describe, expect, test } from "bun:test";
import { harness } from "./auth/auth.test-support.ts";
import { call, makeService, mcpRequest, TRANSPORT_TEXT } from "./service.test-support.ts";

const both = { bearer: true, oauth: true };

const quiet = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const badGateway = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => new Response("bad gateway", { status: 502, statusText: "Bad Gateway" }),
});
// Accepts the connection and never answers (up to 1.7.29: jose's 5 s JWKSTimeout).
const stalled = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: { data() {}, open() {} },
});
// Accepts, then closes on the request: a reset.
const resets = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(s) {
      s.end();
    },
    open() {},
  },
});
// Bound, then closed: a refused connection.
const refusedPort = quiet.port;
quiet.stop(true);
afterAll(() => {
  badGateway.stop(true);
  stalled.stop(true);
  resets.stop(true);
});

async function answerFor(baseURL: string) {
  const h = harness("invited", (o) => ({ ...o, baseURL }));
  const ctx = await h.layer.instance.$context;
  const api = h.layer.instance.api as unknown as {
    signJWT(o: { body: { payload: Record<string, unknown> } }): Promise<{ token: string }>;
  };
  const { token } = await api.signJWT({
    body: {
      payload: {
        sub: "user-1",
        aud: h.layer.resource,
        azp: "client-1",
        scope: "openid mcp:tools",
        iss: ctx.baseURL,
      },
    },
  });
  const { service, log } = makeService({
    profile: TRANSPORT_TEXT,
    auth: h.layer,
    acceptCredentials: () => both,
  });
  const res = await service.handle(
    mcpRequest(call("echo", { text: "x" }), { token, headers: { host: "app.example.test" } }),
    {},
  );
  const threw = log.lines.filter(([e]) => e === "serve.auth_threw").map(([, f]) => f);
  return {
    status: res?.status,
    retryAfter: res?.headers.get("retry-after"),
    threw: threw.map((f) => [f.errorClass, f.jwks ?? false, f.authUnreachable ?? false]),
  };
}

describe("the real verifier reads its keys in process (Better Auth 1.7.30)", () => {
  const ok = { status: 200, retryAfter: null, threw: [] };

  test("a refused /jwks connection is never dialled: the token verifies", async () => {
    expect(await answerFor(`http://127.0.0.1:${refusedPort}`)).toEqual(ok);
  });

  test("a connection reset on /jwks is never dialled: the token verifies", async () => {
    expect(await answerFor(`http://127.0.0.1:${resets.port}`)).toEqual(ok);
  });

  test("an HTTP error from /jwks is never fetched: the token verifies", async () => {
    expect(await answerFor(`http://127.0.0.1:${badGateway.port}`)).toEqual(ok);
  });

  test("a /jwks that never answers is never waited on: the token verifies", async () => {
    expect(await answerFor(`http://127.0.0.1:${stalled.port}`)).toEqual(ok);
  });
});
