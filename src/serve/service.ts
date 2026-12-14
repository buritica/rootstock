// createMcpService: the request pipeline of contract §3.2, in order, and the
// shutdown of §3.7. Every answer a profile can vary is a profile value; the
// bytes that mimic the SDK are built in bodies.ts and checked against it.
//
// Known behaviors, kept on purpose:
// - A batch over the serving capacity is refused 429 and drains the bucket,
//   as the loop it reproduces did.
// - Limits live in memory, per process: N instances allow N times the rate.
// - The turn budget is keyed by the client-sent turn id; source keys fall
//   back to "unknown", so clients behind a proxy that sends no address share
//   one refusal bucket.
// - A JWKS outage charges each client's refusal token, like any auth throw.
// - serve.request carries no requestId by default (it would move existing
//   log goldens); profile.logRequestId turns it on.
// - Readiness omits a non-gating probe that cannot answer; a gating one reads
//   "unreachable" and answers 503 (D116).
// - On an SSE answer, serve.request's `ms` is time to headers; the sink's
//   `durationMs` is the call's.
// - Nothing flushes sinks for a stdio server: its owner calls each sink's
//   `idle()` on exit.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  type AuthInfo,
  createMcpHandler,
  isJsonContentType,
  McpServer,
  readRequestBody,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import * as bodies from "./bodies.ts";
import {
  checkToolThrow,
  installSeamsWith,
  LOCAL_CALLER,
  type RequestContext,
  type ServeHooks,
  seamRuntime,
} from "./call.ts";
import { raceDeadline } from "./deadline.ts";
import {
  className,
  configError,
  isNonNegativeInteger,
  isNonNegativeNumber,
  isPositiveInteger,
  safeLog,
} from "./errors.ts";
import { sourceKeyFor } from "./hardening.ts";
import { hostGuard, unroutableRefusal } from "./host-check.ts";
import { type InstructionOptions, instructionsFor } from "./instructions.ts";
import { type BucketLimiter, createBucketLimiter, type Limits } from "./limits.ts";
import {
  acceptOk,
  headerClaimsModern,
  isModernRequest,
  legacyAcceptRefuses,
  MCP_PROTOCOL_SHAPE,
  parseBody,
  UNPARSABLE,
} from "./protocol-era.ts";
import type { ServeSkills } from "./skills.ts";
import {
  type Caller,
  type Clock,
  canReadResource,
  expandScopes,
  type LogEvent,
  type MethodAnswer,
  type RandomId,
  type ServeProfile,
  type StoppableServer,
  type Timers,
  type ToolScopes,
  type UsageWiring,
} from "./types.ts";

/**
 * The part of `serve/auth`'s AuthLayer that serve calls, declared here
 * because serve may not import serve/auth (contract §3.1). Not exported under
 * that name; a test pins serve/auth's AuthLayer assignable to it.
 */
interface ServeAuthLayer {
  /** Better Auth's routes, with the layer's own headers and 429 log. */
  handle(req: Request): Promise<Response>;
  page(path: "/login" | "/consent", url: URL): Response;
  asset(path: string): Response | null;
  /** requireMcpAuth: its own 401/403 challenge, or `next` with the verified claims. Throws on a JWKS failure. */
  verify(
    req: Request,
    next: (req: Request, claims: Readonly<Record<string, unknown>>) => Promise<Response>,
  ): Promise<Response>;
  /** Resolves when no send the layer scheduled is pending. */
  idle(): Promise<void>;
}

export interface McpServiceOptions extends InstructionOptions {
  profile: ServeProfile;
  serverInfo: { name: string; version: string };
  registerTools(server: McpServer, ctx: RequestContext): void | Promise<void>;
  auth?: ServeAuthLayer;
  /**
   * Static tokens: a Caller stops auth here, a Response is returned, undefined
   * falls through. A returned Response spends no refusal token, so answer a
   * wrong token with undefined (the bearer 401, charged) unless that is meant.
   */
  credentials?: (req: Request) => Caller | Response | undefined;
  /** Which credentials this request may present; `bearer: false` is a public (OAuth-only) face. */
  acceptCredentials?: (
    req: Request,
    info: { remoteAddress?: string },
  ) => { bearer: boolean; oauth: boolean };
  /**
   * Scopes added to `oauthScopes`; a throw, or an answer that is not a string
   * array, falls back to `oauthScopes`. Called only once the caller passed
   * the serving check (0.17.0): a serving 429 costs no call.
   */
  resolveScopes?: (claims: Readonly<Record<string, unknown>>) => Promise<readonly string[]>;
  toolScopes: ToolScopes;
  /**
   * Skills over MCP (SEP-2640), from `loadServeSkills`: attached to each
   * request's server, before `registerTools`, when the caller holds the scope
   * `toolScopes.resources` gives the catalog's base URI. Absent: none (0.33.0).
   */
  skills?: ServeSkills;
  /**
   * `ttlMs` for the cacheable results of the 2026-07-28 revision, per method;
   * always `cacheScope: "private"` (answers depend on the caller's token).
   * Absent: the SDK's default, 0 (0.33.0). See `RECOMMENDED_CACHE_HINTS`.
   */
  cacheHints?: CacheHints;
  limits: Limits;
  usage: UsageWiring | null;
  hooks: ServeHooks;
  clock: Clock;
  timers: Timers;
  randomId: RandomId;
  /**
   * Every line the service writes. Failure lines carry the raw error as
   * `error: err` beside `errorClass`; the logger decides what of it to keep.
   * A throwing logger loses its line, never the request.
   */
  log: LogEvent;
}

/** The methods whose 2026-07-28 results carry `ttlMs`; `server/discover` is left out on purpose (per-caller instructions). */
export type CacheableMethod =
  | "tools/list"
  | "prompts/list"
  | "resources/list"
  | "resources/templates/list"
  | "resources/read";

export type CacheHints = Readonly<Partial<Record<CacheableMethod, { ttlMs: number }>>>;

const CACHEABLE: readonly CacheableMethod[] = [
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
];

/** Listings five minutes, reads one: lists change only on deploy, and every entry is private. */
export const RECOMMENDED_CACHE_HINTS: CacheHints = Object.freeze({
  "tools/list": { ttlMs: 300_000 },
  "prompts/list": { ttlMs: 300_000 },
  "resources/list": { ttlMs: 60_000 },
  "resources/templates/list": { ttlMs: 300_000 },
  "resources/read": { ttlMs: 60_000 },
});

/** The SDK's `cacheHints` for `hints`, every entry private; refuses an unknown method or a bad ttl. */
function sdkCacheHints(
  hints: CacheHints | undefined,
): Partial<Record<CacheableMethod, { ttlMs: number; cacheScope: "private" }>> | undefined {
  if (hints === undefined) return undefined;
  if (typeof hints !== "object" || hints === null)
    throw configError("createMcpService", "cacheHints must be an object", hints);
  const out: Partial<Record<CacheableMethod, { ttlMs: number; cacheScope: "private" }>> = {};
  for (const [method, hint] of Object.entries(hints)) {
    if (!CACHEABLE.includes(method as CacheableMethod))
      throw configError(
        "createMcpService",
        `cacheHints has no method ${JSON.stringify(method)}`,
        CACHEABLE,
      );
    const ttlMs = (hint as { ttlMs?: unknown } | undefined)?.ttlMs;
    if (!isNonNegativeInteger(ttlMs))
      throw configError(
        "createMcpService",
        `cacheHints[${JSON.stringify(method)}].ttlMs must be an integer >= 0`,
        ttlMs,
      );
    out[method as CacheableMethod] = { ttlMs, cacheScope: "private" };
  }
  return out;
}

/** The text of an SDK diagnostic's arguments, capped. */
function sdkText(args: readonly unknown[]): string {
  const parts = args.map((a) => {
    try {
      return a instanceof Error
        ? `${a.name}: ${a.message}`
        : typeof a === "string"
          ? a
          : JSON.stringify(a);
    } catch {
      return "(unprintable)";
    }
  });
  return parts.join(" ").slice(0, 500);
}

export interface McpService {
  /** null: a path the service does not own (`passUnknown`). */
  handle(req: Request, info: { remoteAddress?: string }): Promise<Response | null>;
  shutdown(o: {
    signal: string;
    server: StoppableServer;
    endPool?: (timeoutS: number) => Promise<unknown>;
  }): Promise<{ drained: boolean; flushed: boolean; poolClosed: boolean }>;
}

const POLL_MS = 50;
const UA_MAX = 200;

/**
 * A JWKS answer read once and replayed to every request that shared the read.
 * The read is built from JWKS_READ_HEADERS, never the caller's headers, so
 * the answer is nobody's in particular; `set-cookie` is still dropped from
 * the replay, so one Set-Cookie never reaches every waiter. `keep`: a 200
 * that set no cookie and does not vary on origin or cookie (or `*`). Each
 * replay hands `body` and `headers` to `new Response`, which copies both; a
 * kept answer's replay sets its cache-control from the TTL left.
 */
interface KeptAnswer {
  status: number;
  statusText: string;
  headers: Headers;
  body: ArrayBuffer;
  keep: boolean;
}

/** The shared JWKS read's only header: Better Auth's JWKS handler reads none. */
const JWKS_READ_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: "application/json",
});

/** A `vary` that makes the answer depend on who asked. */
const CALLER_VARY = /(^|,)\s*(origin|cookie|\*)\s*(,|$)/i;

/** Reads `res` once into a replayable answer, marked `keep` when it may be kept. */
async function readAnswer(res: Response): Promise<KeptAnswer> {
  const headers = new Headers(res.headers);
  const cookie = headers.has("set-cookie");
  headers.delete("set-cookie");
  return {
    status: res.status,
    statusText: res.statusText,
    headers,
    body: await res.arrayBuffer(),
    keep: res.status === 200 && !cookie && !CALLER_VARY.test(res.headers.get("vary") ?? ""),
  };
}

/** profile.jwksCacheMs's entry: one shared read; `expiresAt` once it is a kept 200. */
interface JwksEntry {
  read: Promise<KeptAnswer>;
  startedAt: number;
  expiresAt?: number;
}

/** The most and least a JWKS GET joins a read already in flight, whatever the TTL. */
const JWKS_JOIN_MAX_MS = 10_000;
const JWKS_JOIN_MIN_MS = 1_000;

type Faces = { bearer: boolean; oauth: boolean };
const ALL_FACES: Faces = Object.freeze({ bearer: true, oauth: true });

/** For `finish` on a body serve built itself: the rejection is known, so nothing is read. */
const NO_REJECTION = Object.freeze({ rejection: undefined });

/**
 * Bun 1.3's fetch connection failures. Bun 1.3 (no longer supported) rejects a fetch
 * that cannot connect with a plain Error carrying one of Bun's own codes, not
 * a TypeError, which Better Auth rethrows unwrapped instead of as "JWKS fetch
 * failed". Seen on 1.3.14: refused and unresolvable hosts give
 * ConnectionRefused, an unroutable IPv6 address FailedToOpenSocket. A reset is
 * errno ECONNRESET, which database drivers also throw (verify can touch the
 * DPoP replay store), so it counts only with Bun's own message. Not matched:
 * a TLS failure on 1.3 (a certificate code) stays bodies.internal, where 1.4
 * wraps it as "JWKS fetch failed". These codes name no URL, so on 1.3 a
 * consumer verify's own failed fetch is labelled jwks too.
 */
const BUN_FETCH_CONNECT_CODES: ReadonlySet<unknown> = new Set([
  "ConnectionRefused",
  "FailedToOpenSocket",
]);
const BUN_FETCH_RESET = "The socket connection was closed unexpectedly";

function isBunFetchConnectFailure(err: Error, code: unknown): boolean {
  if (err.constructor !== Error) return false;
  if (BUN_FETCH_CONNECT_CODES.has(code)) return true;
  return code === "ECONNRESET" && err.message.startsWith(BUN_FETCH_RESET);
}

/**
 * Why `requireMcpAuth` could not get the JWKS (@better-auth/core oauth2/verify),
 * or undefined when the throw is something else. `"unreachable"`: the auth
 * server could not be reached (Better Auth 1.7.17's network-error text, Bun
 * 1.3's fetch connection failures, jose's JWKS timeout). `"failed"`: it answered
 * with an HTTP error (`Jwks failed: …`) or an empty set (`No jwks found`).
 * Both are a dependency failure, answered with `bodies.jwksFailure`.
 */
function jwksFailureOf(err: unknown): "unreachable" | "failed" | undefined {
  try {
    if (!(err instanceof Error)) return undefined;
    // jose's timeout by its code, as Better Auth matches it: the class name a
    // minifier can rename, the code is a string field.
    const code: unknown = (err as { code?: unknown }).code;
    if (
      err.message === "JWKS fetch failed" ||
      code === "ERR_JWKS_TIMEOUT" ||
      isBunFetchConnectFailure(err, code)
    ) {
      return "unreachable";
    }
    if (err.message.startsWith("Jwks failed: ") || err.message === "No jwks found") return "failed";
    return undefined;
  } catch {
    return undefined;
  }
}

function clientOf(headers: Headers): RequestContext["client"] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  const ua = (headers.get("user-agent") ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim();
  const protocol = headers.get("mcp-protocol-version");
  return {
    ua: ua === "" ? null : ua.slice(0, UA_MAX),
    mcpProtocol: protocol && MCP_PROTOCOL_SHAPE.test(protocol) ? protocol : null,
  };
}

/** The JSON-RPC message of a 4xx the SDK produced, read from a clone; never throws. */
async function rejectionOf(res: Response): Promise<string | undefined> {
  if (res.status < 400 || res.status >= 500) return undefined;
  try {
    const body = (await res.clone().json()) as { error?: { message?: unknown } };
    const message = body?.error?.message;
    return typeof message === "string" ? message.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

function validate(o: McpServiceOptions): void {
  const p = o.profile;
  if (typeof p?.mcpPath !== "string" || !p.mcpPath.startsWith("/")) {
    throw configError("createMcpService", "profile.mcpPath must start with /", p?.mcpPath);
  }
  checkToolThrow("createMcpService", p.toolThrow);
  for (const [kind, limit] of Object.entries(p.bodyLimit)) {
    if (limit !== null && !isPositiveInteger(limit)) {
      throw configError(
        "createMcpService",
        `profile.bodyLimit.${kind} must be null or an integer > 0`,
        limit,
      );
    }
  }
  if (p.deadlineMs !== null && p.entry?.kind === "handler") {
    // The handler entry answers SSE: a deadline would bound only the time to
    // headers, never the tool, so it is refused rather than half applied.
    throw configError(
      "createMcpService",
      'profile.deadlineMs must be null with entry.kind "handler"',
      p.deadlineMs,
    );
  }
  if (p.deadlineMs !== null && !isPositiveInteger(p.deadlineMs)) {
    throw configError(
      "createMcpService",
      "profile.deadlineMs must be null or an integer > 0",
      p.deadlineMs,
    );
  }
  for (const [k, v] of Object.entries(p.shutdown)) {
    if (!isNonNegativeNumber(v)) {
      throw configError(
        "createMcpService",
        `profile.shutdown.${k} must be a finite number >= 0`,
        v,
      );
    }
  }
  if (p.delegated !== false) {
    for (const which of ["onBehalfOf", "turnId"] as const) {
      const shape = p.delegated[which].shape;
      // A g or y flag makes test() stateful; an unanchored shape matches a substring.
      if (
        !(shape instanceof RegExp) ||
        /[gy]/.test(shape.flags) ||
        !shape.source.startsWith("^") ||
        !shape.source.endsWith("$")
      ) {
        throw configError(
          "createMcpService",
          `profile.delegated.${which}.shape must be anchored ^…$ with no g or y flag`,
          String(shape),
        );
      }
    }
  }
  if (p.logRequestId !== undefined && typeof p.logRequestId !== "boolean") {
    throw configError("createMcpService", "profile.logRequestId must be a boolean", p.logRequestId);
  }
  if (p.jwksCacheMs !== undefined && !isNonNegativeInteger(p.jwksCacheMs)) {
    throw configError(
      "createMcpService",
      "profile.jwksCacheMs must be an integer >= 0",
      p.jwksCacheMs,
    );
  }
  if (
    p.hostCheck !== false &&
    p.hostCheck.appliesTo === "all-but-public-auth" &&
    o.acceptCredentials === undefined
  ) {
    throw configError(
      "createMcpService",
      'hostCheck.appliesTo "all-but-public-auth" needs acceptCredentials, which decides the face',
    );
  }
}

/** The per-request state the entry and the handler entry's factory read. */
interface Exchange {
  ctx: RequestContext;
  instructions: string | undefined;
  timedOut: () => boolean;
  /** The per-request server, once built; closed when the deadline expires. */
  server: McpServer | undefined;
  /** Tool calls of this request still running. */
  calls: Set<Promise<unknown>>;
  /** The latest error the handler entry reported for this request (factory throws included). */
  failure: { err: unknown } | undefined;
}

/** A refusal the entry would make itself, with the JSON-RPC message its log line carries. */
interface EntryRefusal {
  res: Response;
  rejection: string;
}

/** What differs between the two entries, chosen once when the service is built. */
interface Entry {
  run(req: Request, x: Exchange, parsedBody: unknown, authInfo: AuthInfo): Promise<Response>;
  /** 5.8 before the body is read, in the entry's order. */
  preBody(r: Request): EntryRefusal | undefined;
  /** 5.8 after the parse (the handler's legacy leg checks Accept only now). */
  afterParse(r: Request, parsed: unknown): Promise<EntryRefusal | undefined>;
  tooLarge(limit: number): EntryRefusal;
  /** null: nothing to close at shutdown. */
  close: (() => Promise<unknown>) | null;
}

export function createMcpService(o: McpServiceOptions): McpService {
  validate(o);
  const { clock, timers, toolScopes, hooks } = o;
  // A copy: the profile validate() checked is the one every request sees.
  const profile: ServeProfile = Object.freeze({ ...o.profile });
  // Wrapped once: a throwing logger never changes an answer.
  const log: LogEvent = safeLog((event, fields) =>
    o.log(
      Object.hasOwn(profile.logNames, event) ? (profile.logNames[event] ?? event) : event,
      fields,
    ),
  );
  const instructionsOf = instructionsFor(o, log);
  const cacheHints = sdkCacheHints(o.cacheHints);
  // SDK 2.5.0 server diagnostics: to the service's log (2.4.0 ignores the
  // option). The HTTP handler keeps the SDK's default: its one diagnostic is
  // a startup note on JSON responses, which would move every app's log goldens.
  const sdkLogger = {
    warn: (...args: unknown[]) => log("serve.sdk_warning", { message: sdkText(args) }),
  };
  const limiter = (b: Limits["refusal"]): BucketLimiter | null =>
    b === null ? null : createBucketLimiter({ ...b, clock });
  const refusal = limiter(o.limits.refusal);
  const serving = limiter(o.limits.serving);
  // Built now so a limits tool toolScopes lacks is refused at build; its
  // throttled serve.rate_limited log is shared with the tool buckets.
  const { rateLimited } = seamRuntime(o.limits, toolScopes, clock, log);
  const allScopes = expandScopes(toolScopes, Object.keys(toolScopes.implies));
  const baseScopes = expandScopes(toolScopes, profile.oauthScopes);
  // The JWKS route is unmetered (F2): the server fetches its own JWKS.
  const jwksPaths = new Set(profile.authPrefixes.api.map((p) => `${p.replace(/\/$/, "")}/jwks`));
  const jwksTtl = profile.jwksCacheMs ?? 0;
  /**
   * profile.jwksCacheMs: per JWKS path, the read in flight (started at
   * `startedAt`) or the 200 kept until `expiresAt`.
   */
  const jwksCache = new Map<string, JwksEntry>();
  // A read in flight longer than this is not joined: a hung upstream read
  // would otherwise hold every later JWKS GET forever. Floored, so a tiny TTL
  // still shares a slow read instead of sending every miss upstream.
  const jwksJoinMs = Math.min(Math.max(jwksTtl, JWKS_JOIN_MIN_MS), JWKS_JOIN_MAX_MS);
  const delegated =
    profile.delegated === false
      ? null
      : { ...profile.delegated, clients: new Set(profile.delegated.clients) };
  if (o.auth === undefined && o.credentials === undefined && !profile.requireCaller) {
    // Every HTTP caller is the local caller with every scope: right for a
    // loopback dev server, wrong anywhere else, so it is said once at boot.
    log("serve.unauthenticated_http", { mcpPath: profile.mcpPath });
  }
  const hc = profile.hostCheck;
  const host =
    hc === false
      ? null
      : { guard: hostGuard(hc), privateFirst: hc.appliesTo === "all-but-public-auth" };

  /**
   * The Host/Origin refusal at `step`, or undefined. Under
   * "all-but-public-auth" the private face is checked at step 2, before any
   * route; every other MCP request is checked at 5.1.
   */
  const hostRefusal = (
    req: Request,
    faces: Faces,
    step: 2 | 5,
    sourceKey: string,
    idField: { requestId?: string } = {},
  ): Response | undefined => {
    if (host === null) return undefined;
    const atStep2 = host.privateFirst && faces.bearer;
    const res = atStep2 === (step === 2) ? host.guard(req) : undefined;
    if (res !== undefined) hostRefusedLog(req, sourceKey, undefined, idField);
    return res;
  };

  // serve.host_refused, at most once per source key per minute: a wrong host
  // list refuses everything, and the 404 alone looks like a route 404.
  const HOST_LOG_MS = 60_000;
  const HOST_LOG_KEYS = 1_024;
  const hostLogged = new Map<string, number>();
  const hostRefusedLog = (
    req: Request,
    sourceKey: string,
    reason?: "unroutable",
    idField: { requestId?: string } = {},
  ) => {
    const t = clock.monotonic();
    const at = hostLogged.get(sourceKey);
    if (at !== undefined && t - at < HOST_LOG_MS) return;
    hostLogged.delete(sourceKey);
    hostLogged.set(sourceKey, t);
    if (hostLogged.size > HOST_LOG_KEYS) {
      const oldest = hostLogged.keys().next().value;
      if (oldest !== undefined) hostLogged.delete(oldest);
    }
    log("serve.host_refused", {
      sourceKey,
      host: (req.headers.get("host") ?? "").slice(0, 200),
      origin: (req.headers.get("origin") ?? "").slice(0, 200),
      ...(reason === undefined ? {} : { reason }),
      ...idField,
    });
  };

  const methodAnswer = (method: string): MethodAnswer | null =>
    method === "POST" ? null : method === "GET" ? profile.methods.get : profile.methods.other;

  const exchange = new AsyncLocalStorage<Exchange>();
  /**
   * Tool calls still running after their deadline answered. The dispatch
   * itself cannot be tracked: a closed transport never settles it.
   */
  const orphans = new Set<Promise<unknown>>();

  const buildServer = async (x: Exchange): Promise<McpServer> => {
    const server = new McpServer(o.serverInfo, {
      instructions: x.instructions,
      logger: sdkLogger,
      ...(cacheHints === undefined ? {} : { cacheHints }),
    });
    x.server = server;
    installSeamsWith(
      server,
      {
        profile,
        caller: x.ctx.caller,
        toolScopes,
        limits: o.limits,
        usage: o.usage,
        ctx: x.ctx,
        hooks,
        clock,
        log,
      },
      {
        timedOut: x.timedOut,
        onCall: (c) => {
          x.calls.add(c);
          const done = () => x.calls.delete(c);
          c.then(done, done);
        },
      },
    );
    // Skills first: one skills extension per server, and an app's own
    // registerResource calls must not take the skill:// template's place.
    if (o.skills !== undefined && canReadResource(toolScopes, x.ctx.caller, o.skills.baseUri))
      o.skills.catalog.attach(server);
    await o.registerTools(server, x.ctx);
    return server;
  };

  const entry = buildEntry();

  function buildEntry(): Entry {
    const kind = profile.entry.kind;
    const notAcceptable = (): EntryRefusal => ({
      res: bodies.notAcceptable(),
      rejection: bodies.ACCEPT_TEXT,
    });
    const contentType = (r: Request): EntryRefusal | undefined =>
      isJsonContentType(r.headers.get("content-type"))
        ? undefined
        : { res: bodies.unsupportedMediaType(kind), rejection: bodies.CONTENT_TYPE_TEXT };
    const tooLarge = (limit: number): EntryRefusal => ({
      res: bodies.tooLarge(kind, limit),
      rejection: bodies.tooLargeText(limit),
    });
    const optsOf = (parsedBody: unknown, authInfo: AuthInfo) => ({
      ...(parsedBody === undefined ? {} : { parsedBody }),
      authInfo,
    });

    /** The 2025 transport's Accept rule, applied once the body says the request is 2025-era. */
    const legacyAccept = async (r: Request, parsed: unknown) =>
      (await legacyAcceptRefuses(r, parsed)) ? notAcceptable() : undefined;
    const limits = Object.values(profile.bodyLimit).filter((v): v is number => v !== null);
    // A factory throw, or any other fault the SDK handler reports, is kept on
    // the exchange (the latest wins: an early report can be a benign
    // rejection): the handler's own 500 then becomes serve's (bodies.internal
    // and serve.request_failed), on the legacy leg as on the modern one.
    const report = (err: unknown) => {
      const x = exchange.getStore();
      if (x !== undefined) x.failure = { err };
    };
    const sdkHandler = (legacy: "stateless" | "reject") => {
      const handler = createMcpHandler(
        async () => {
          const x = exchange.getStore();
          if (x === undefined)
            throw new Error("rootstock serve: the MCP handler ran outside a request");
          try {
            const server = await buildServer(x);
            // Past the transport entry's deadline the answer is already sent: no tool may start.
            if (x.timedOut()) throw new Error("rootstock serve: the deadline passed");
            return server;
          } catch (err) {
            report(err);
            throw err;
          }
        },
        {
          legacy,
          onerror: report,
          // The transport entry answers JSON only, and its deadline bounds
          // the whole answer, never just the time to headers.
          ...(legacy === "reject" ? { responseMode: "json" as const } : {}),
          ...(limits.length > 0 ? { maxRequestBodySize: Math.max(...limits) } : {}),
        },
      );
      const run: Entry["run"] = async (req, x, parsedBody, authInfo) => {
        const res = await exchange.run(x, () => handler.fetch(req, optsOf(parsedBody, authInfo)));
        if (res.status === 500 && x.failure !== undefined) throw x.failure.err;
        return res;
      };
      return { run, close: () => handler.close() };
    };

    if (kind === "handler") {
      return {
        ...sdkHandler("stateless"),
        preBody: contentType,
        // An unparsable or 2025-era body goes to the legacy leg, whose
        // transport checks Accept before anything else.
        afterParse: legacyAccept,
        tooLarge,
      };
    }
    // The transport entry serves 2025-era requests itself, as it always has,
    // and hands a 2026-07-28 request (see isModernRequest) to the SDK's
    // modern-only handler; the transport alone answers those 400.
    const modernLeg = sdkHandler("reject");
    return {
      async run(req, x, parsedBody, authInfo) {
        if (parsedBody !== undefined && (await isModernRequest(req, parsedBody))) {
          return modernLeg.run(req, x, parsedBody, authInfo);
        }
        let server: McpServer | undefined;
        // Past the deadline the answer is already sent: no tool may start.
        const expired = () => bodies.internal(profile.bodies.internal);
        try {
          server = await buildServer(x);
          if (x.timedOut()) return expired();
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });
          await server.connect(transport);
          if (x.timedOut()) return expired();
          return await transport.handleRequest(req, optsOf(parsedBody, authInfo));
        } finally {
          try {
            server?.close().catch(() => {});
          } catch {
            // A close failure never eats the response.
          }
        }
      },
      preBody: (r) => (acceptOk(r) || headerClaimsModern(r) ? contentType(r) : notAcceptable()),
      // Only a request whose header claimed a modern revision reaches here
      // without the Accept; a 2025-era body among those still answers 406.
      afterParse: legacyAccept,
      tooLarge,
      // null keeps serve.stopped's entryClosed "none" for this entry: the
      // modern leg answers JSON, and server.stop(true) ends any listen stream.
      close: null,
    };
  }

  const refused = (method: string, sourceKey: string): Response | undefined => {
    if (refusal === null || refusal.allow(sourceKey)) return undefined;
    rateLimited("refusal", { method, sourceKey });
    return bodies.tooManyRequests();
  };

  const authRequest = async (
    req: Request,
    sourceKey: string,
    pathname: string,
    auth: ServeAuthLayer,
  ) => {
    const res = await auth.handle(req);
    log("serve.auth_request", { method: req.method, sourceKey, pathname, status: res.status });
    return res;
  };

  /**
   * A JWKS GET under profile.jwksCacheMs: the kept 200 while it is fresh,
   * else one upstream read that concurrent misses share. A read in flight
   * for `jwksJoinMs` or longer is abandoned to its own waiters and a fresh
   * one started (serve.jwks_read_abandoned). The read is a GET of the same
   * URL with JWKS_READ_HEADERS and no signal: no caller's headers reach it,
   * and one caller's abort does not reject the others. Each request logs its
   * own serve.auth_request, with `cached: true` when it was served from a
   * kept 200; a read that throws rejects every waiter.
   */
  const cachedJwks = async (
    req: Request,
    sourceKey: string,
    pathname: string,
    auth: ServeAuthLayer,
  ): Promise<Response> => {
    const now = clock.monotonic();
    let entry = jwksCache.get(pathname);
    const cached = entry?.expiresAt !== undefined && now < entry.expiresAt;
    const inFlight = entry !== undefined && entry.expiresAt === undefined;
    const ageMs = entry === undefined ? 0 : now - entry.startedAt;
    if (entry === undefined || (inFlight ? ageMs >= jwksJoinMs : !cached)) {
      if (inFlight) log("serve.jwks_read_abandoned", { pathname, ageMs: Math.round(ageMs) });
      const upstream = new Request(req.url, { method: "GET", headers: JWKS_READ_HEADERS });
      const read = auth.handle(upstream).then(readAnswer);
      const e: JwksEntry = { read, startedAt: now };
      entry = e;
      jwksCache.set(pathname, e);
      read.then(
        (a) => {
          if (a.keep) e.expiresAt = clock.monotonic() + jwksTtl;
          if (jwksCache.get(pathname) === e && !a.keep) jwksCache.delete(pathname);
        },
        () => {
          if (jwksCache.get(pathname) === e) jwksCache.delete(pathname);
        },
      );
    }
    const e = entry;
    const a = await e.read;
    let headers = a.headers;
    if (a.keep) {
      // The TTL left, so a downstream cache does not hold it for ~2x the TTL.
      const left = Math.max(0, (e.expiresAt ?? clock.monotonic() + jwksTtl) - clock.monotonic());
      headers = new Headers(a.headers);
      headers.set("cache-control", `public, max-age=${Math.floor(left / 1000)}`);
    }
    const res = new Response(a.body, { status: a.status, statusText: a.statusText, headers });
    log("serve.auth_request", {
      method: req.method,
      sourceKey,
      pathname,
      status: res.status,
      ...(cached ? { cached: true } : {}),
    });
    return res;
  };

  /** Step 3: the auth routes the service owns, or undefined. */
  async function authRoute(
    req: Request,
    url: URL,
    sourceKey: string,
  ): Promise<Response | undefined> {
    const auth = o.auth;
    if (auth === undefined) return undefined;
    const { pathname } = url;
    if (profile.authPrefixes.wellKnown.some((p) => pathname.startsWith(p))) {
      return authRequest(req, sourceKey, pathname, auth);
    }
    if (profile.authPrefixes.api.some((p) => pathname.startsWith(p))) {
      if (!jwksPaths.has(pathname)) {
        return refused(req.method, sourceKey) ?? authRequest(req, sourceKey, pathname, auth);
      }
      return jwksTtl > 0 && req.method === "GET"
        ? cachedJwks(req, sourceKey, pathname, auth)
        : authRequest(req, sourceKey, pathname, auth);
    }
    if (req.method !== "GET") return undefined;
    if (pathname === "/login" || pathname === "/consent") {
      return refused(req.method, sourceKey) ?? auth.page(pathname, url);
    }
    return auth.asset(pathname) ?? undefined;
  }

  function delegatedOf(
    req: Request,
    caller: Caller,
    idField: { requestId?: string },
  ): RequestContext["delegated"] {
    const d = delegated;
    if (d === null) return { onBehalfOf: null, turnId: null };
    const read = (spec: { header: string; shape: RegExp }): string | null => {
      const value = req.headers.get(spec.header);
      if (value === null) return null;
      // Delegated clients are OAuth clients (their sub): a static token or a
      // local caller with the same name is not one.
      const reason =
        caller.kind !== "oauth" || !d.clients.has(caller.name)
          ? "not-delegating-client"
          : !spec.shape.test(value)
            ? "malformed"
            : null;
      if (reason === null) return value;
      log("serve.delegated_header_ignored", {
        caller: caller.name,
        ...idField,
        header: spec.header,
        reason,
      });
      return null;
    };
    return { onBehalfOf: read(d.onBehalfOf), turnId: read(d.turnId) };
  }

  /** Step 5 and the auth half of step 1 for a non-POST. */
  async function mcp(
    req: Request,
    url: URL,
    sourceKey: string,
    faces: Faces,
    answer: MethodAnswer | null,
  ): Promise<Response> {
    const method = req.method;
    const started = clock.monotonic();
    // profile.logRequestId: minted up front, so every line that ends the
    // exchange carries it, a refusal's included; ctx.requestId is the same id.
    const requestId = profile.logRequestId === true ? o.randomId() : undefined;
    const idField = requestId === undefined ? {} : { requestId };
    let callerName: string | undefined;
    const passedAuth = new WeakSet<Response>();
    // Set by the first serve.request or serve.request_failed line; one per exchange.
    let logged = false;
    const common = (status: number) => ({
      method,
      sourceKey,
      ...(callerName === undefined ? {} : { caller: callerName }),
      ...idField,
      status,
      ms: Math.round(clock.monotonic() - started),
    });
    /** Logs serve.request once; `known` skips reading the rejection from the body. */
    const finish = async (
      res: Response,
      extra: Readonly<Record<string, unknown>> = {},
      known?: { rejection: string | undefined },
    ): Promise<Response> => {
      if (logged) return res;
      logged = true;
      const rejection = known === undefined ? await rejectionOf(res) : known.rejection;
      log("serve.request", {
        ...common(res.status),
        ...extra,
        ...(rejection === undefined ? {} : { rejection }),
      });
      return res;
    };
    // Set when afterAuth reaches its serve.request: the line is written only
    // once aroundRequest has returned, so a throw after next() logs the 500.
    let deferred:
      | {
          res: Response;
          extra: Readonly<Record<string, unknown>>;
          known?: { rejection: string | undefined };
        }
      | undefined;
    const settle = (
      res: Response,
      extra: Readonly<Record<string, unknown>>,
      known?: { rejection: string | undefined },
    ): Response => {
      deferred = { res, extra, ...(known === undefined ? {} : { known }) };
      return res;
    };
    /** Logs serve.request_failed once and answers bodies.internal. */
    const fail = (
      reason: "threw" | "deadline",
      extra: Readonly<Record<string, unknown>>,
      detail: Readonly<Record<string, unknown>> = {},
    ): Response => {
      if (!logged) {
        logged = true;
        log("serve.request_failed", { ...common(500), ...extra, reason, ...detail });
      }
      return bodies.internal(profile.bodies.internal);
    };
    /** An auth refusal: one refusal token spent, and its line. */
    const chargeRefusal = (event: string, fields: Readonly<Record<string, unknown>>) => {
      refusal?.allow(sourceKey);
      log(event, { method, sourceKey, ...idField, ...fields });
    };
    /** 429 when the source holds no refusal token, spending none. */
    const peekRefusal = (): Response | undefined => {
      if (refusal === null || refusal.peek(sourceKey)) return undefined;
      rateLimited("refusal", { method, sourceKey, ...idField });
      return bodies.tooManyRequests();
    };

    if (answer === "405-first") return finish(bodies.methodNotAllowed(), {}, NO_REJECTION);
    const res = await authenticated();
    // rev 3.1: every non-POST exit logs serve.request.
    return answer === null ? res : finish(res);

    async function authenticated(): Promise<Response> {
      // 5.1, 5.2
      const early = hostRefusal(req, faces, 5, sourceKey, idField) ?? peekRefusal();
      if (early) return early;
      // 5.3
      if (o.credentials !== undefined && faces.bearer) {
        const c = o.credentials(req);
        if (c instanceof Response) return c;
        if (c !== undefined) return proceed(req, c.name, () => c);
      }
      if (o.auth !== undefined && faces.oauth) return viaOAuth(o.auth);
      if (o.credentials !== undefined || o.auth !== undefined) {
        chargeRefusal("serve.unauthorized", { status: 401 });
        return bodies.bearerUnauthorized();
      }
      // 5.6: nobody to authenticate against.
      const nobody: Caller = profile.requireCaller
        ? { name: "none", kind: "none", scopes: new Set() }
        : LOCAL_CALLER(allScopes);
      return proceed(req, nobody.name, () => nobody);
    }

    /** `oauthScopes` plus what `resolveScopes` adds; never throws. */
    async function scopesOf(
      sub: string,
      claims: Readonly<Record<string, unknown>>,
    ): Promise<ReadonlySet<string>> {
      let extra: readonly string[] = [];
      if (o.resolveScopes !== undefined) {
        try {
          const got: unknown = await o.resolveScopes(claims);
          if (Array.isArray(got) && got.every((v) => typeof v === "string")) extra = got;
          else {
            log("serve.scope_resolve_failed", {
              caller: sub,
              ...idField,
              errorClass: "NotAStringArray",
            });
          }
        } catch (err) {
          log("serve.scope_resolve_failed", {
            caller: sub,
            ...idField,
            errorClass: className(err),
          });
        }
      }
      return extra.length === 0
        ? baseScopes
        : expandScopes(toolScopes, [...profile.oauthScopes, ...extra]);
    }

    // 5.4–5.6
    async function viaOAuth(auth: ServeAuthLayer): Promise<Response> {
      let res: Response;
      try {
        res = await auth.verify(req, async (verified, claims) => {
          const sub = claims.sub;
          if (typeof sub !== "string" || sub.length === 0) {
            return bodies.unauthorizedNoSub(profile.bodies.unauthorizedNoSub);
          }
          // Resolved past the serving check: a 429 costs no resolveScopes call.
          return proceed(verified, sub, async () => ({
            name: sub,
            kind: "oauth",
            scopes: await scopesOf(sub, claims),
            claims,
          }));
        });
      } catch (err) {
        const jwks = jwksFailureOf(err);
        chargeRefusal("serve.auth_threw", {
          errorClass: className(err),
          ...(jwks ? { jwks: true } : {}),
          ...(jwks === "unreachable" ? { authUnreachable: true } : {}),
          error: err,
        });
        return jwks
          ? bodies.jwksFailure(profile.bodies.jwksFailure)
          : bodies.internal(profile.bodies.internal);
      }
      // A 401/403 from past authentication (the SDK's scope 403, an
      // aroundRequest answer) is the request's, not an auth refusal.
      if ((res.status === 401 || res.status === 403) && !passedAuth.has(res)) {
        chargeRefusal("serve.unauthorized", { status: res.status });
      }
      return res;
    }

    /**
     * 5.7 onward; never throws, and marks what it answers as authenticated.
     * `name` is the serving bucket's key; `callerOf` runs only once the
     * serving check passed.
     */
    async function proceed(
      r: Request,
      name: string,
      callerOf: () => Caller | Promise<Caller>,
    ): Promise<Response> {
      const res = await proceedUnmarked(r, name, callerOf);
      passedAuth.add(res);
      return res;
    }

    async function proceedUnmarked(
      r: Request,
      name: string,
      callerOf: () => Caller | Promise<Caller>,
    ): Promise<Response> {
      callerName = name;
      try {
        if (serving !== null && !serving.allow(name)) {
          rateLimited("serving", { method, sourceKey, caller: name, ...idField });
          return bodies.tooManyRequests();
        }
        const caller = await callerOf();
        const ctx: RequestContext = Object.freeze({
          caller,
          requestId: requestId ?? o.randomId(),
          request: { headers: r.headers, url },
          delegated: delegatedOf(r, caller, idField),
          client: clientOf(r.headers),
        });
        const fields = (): Readonly<Record<string, unknown>> => {
          try {
            return hooks.requestFields?.(ctx) ?? {};
          } catch {
            return {};
          }
        };
        const run = () => afterAuth(r, ctx, fields);
        const res = await (hooks.aroundRequest ? hooks.aroundRequest(r, run) : run());
        const d = deferred;
        if (d === undefined) return res;
        // aroundRequest may answer its own response: log what is answered.
        return await finish(res, d.extra, res === d.res ? d.known : undefined);
      } catch (err) {
        return fail("threw", {}, { errorClass: className(err), error: err });
      }
    }

    async function afterAuth(
      r: Request,
      ctx: RequestContext,
      fields: () => Readonly<Record<string, unknown>>,
    ): Promise<Response> {
      const caller = ctx.caller;
      const authInfo: AuthInfo = { token: "", clientId: caller.name, scopes: [...caller.scopes] };
      let timedOut = false;
      const x: Exchange = {
        ctx,
        instructions: undefined,
        timedOut: () => timedOut,
        server: undefined,
        calls: new Set(),
        failure: undefined,
      };
      if (answer === "auth-then-405") return settle(bodies.methodNotAllowed(), {}, NO_REJECTION);
      if (answer === "auth-then-entry") {
        return settle(await entry.run(r, x, undefined, authInfo), fields());
      }
      // 5.8: the entry's own pre-body checks, in its order and with its bytes.
      const refuse = (e: EntryRefusal) => settle(e.res, fields(), { rejection: e.rejection });
      const pre = entry.preBody(r);
      if (pre) return refuse(pre);
      const limit = profile.bodyLimit[caller.kind];
      let text: string | undefined;
      try {
        const read = await readRequestBody(r, limit ?? Number.POSITIVE_INFINITY);
        if (read.tooLarge) return refuse(entry.tooLarge(limit ?? 0));
        text = read.text;
      } catch {
        text = undefined;
      }
      const parsed = parseBody(text);
      const late = await entry.afterParse(r, parsed);
      if (late) return refuse(late);
      if (parsed === UNPARSABLE) {
        log("serve.bad_request", {
          method,
          sourceKey,
          caller: caller.name,
          ...idField,
          status: 400,
        });
        return bodies.parseError(profile.bodies.parseError);
      }
      // One more serving token per message after the first.
      if (
        Array.isArray(parsed) &&
        parsed.length > 1 &&
        serving !== null &&
        !serving.allowN(caller.name, parsed.length - 1)
      ) {
        rateLimited("serving", {
          method,
          sourceKey,
          caller: caller.name,
          batch: parsed.length,
          ...idField,
        });
        return bodies.tooManyRequests();
      }
      x.instructions = instructionsOf(parsed, r.headers, caller, {
        caller: caller.name,
        ...idField,
      });
      // 5.9–5.10. On expiry the per-request server is closed, but a tool
      // handler cannot be stopped: one that never returns keeps its
      // concurrency slot until it does. raceDeadline keeps the losing
      // dispatch's rejection handled.
      const dispatch = entry.run(r, x, parsed, authInfo);
      let res: Response;
      if (profile.deadlineMs === null) res = await dispatch;
      else {
        const won = await raceDeadline(timers, profile.deadlineMs, dispatch, () => {
          timedOut = true;
          x.server?.close().catch(() => {});
          // Shutdown counts each running call as pending until it settles.
          for (const c of x.calls) {
            orphans.add(c);
            const done = () => orphans.delete(c);
            c.then(done, done);
          }
        });
        if (won === "timeout") return fail("deadline", fields());
        res = won.value;
      }
      // 5.11
      return settle(res, fields());
    }
  }

  let stopping: ReturnType<McpService["shutdown"]> | undefined;

  async function stop({
    signal,
    server,
    endPool,
  }: Parameters<McpService["shutdown"]>[0]): ReturnType<McpService["shutdown"]> {
    const s = profile.shutdown;
    const sleep = (ms: number) => new Promise<void>((resolve) => timers.set(ms, resolve));
    /** "ok", "timeout", or "threw:<errorClass>". */
    const bounded = async (work: () => unknown, ms: number): Promise<string> => {
      try {
        const r = await raceDeadline(timers, ms, Promise.resolve().then(work));
        return r === "timeout" ? "timeout" : "ok";
      } catch (err) {
        return `threw:${className(err)}`;
      }
    };
    log("serve.stopping", { signal });
    // Requests in the server, plus tool calls still running past a deadline.
    const pending = () => server.pending() + orphans.size;
    let drained = false;
    try {
      void Promise.resolve(server.stop()).catch(() => {});
      const until = clock.monotonic() + s.drainMs;
      while (pending() > 0 && clock.monotonic() < until) await sleep(POLL_MS);
      drained = pending() === 0;
    } catch {
      // drained stays false.
    }
    const forced = await bounded(() => server.stop(true), s.forceMs);
    const entryClosed = entry.close === null ? "none" : await bounded(entry.close, s.forceMs);
    // allSettled: one sink that rejects at once must not end the wait (and
    // close the pool) under the others. Flushed means every one fulfilled;
    // flushFailed names the rest.
    const waits = [
      ...(o.usage?.sinks ?? []).map((sink, i) => ({
        name: `sink[${i}]`,
        work: () => sink.idle?.(),
      })),
      // The spend writes meter() queued, before the pool they write through ends.
      ...(o.usage?.spend == null ? [] : [{ name: "spend", work: () => o.usage?.spend?.idle?.() }]),
      ...(o.auth === undefined ? [] : [{ name: "auth", work: () => o.auth?.idle() }]),
    ].map(({ name, work }) => {
      const w = { name, state: "timeout", done: Promise.resolve() };
      w.done = Promise.resolve()
        .then(work)
        .then(
          () => {
            w.state = "ok";
          },
          (err) => {
            w.state = `threw:${className(err)}`;
          },
        );
      return w;
    });
    await raceDeadline(timers, s.flushMs, Promise.all(waits.map((w) => w.done)));
    const flushFailed = waits.filter((w) => w.state !== "ok").map((w) => `${w.name}:${w.state}`);
    const flushed = flushFailed.length === 0;
    let poolClosed = false;
    let poolReason = "none";
    let poolMs = 0;
    let poolErrorClass: string | undefined;
    if (endPool !== undefined) {
      const at = clock.monotonic();
      try {
        const ended = await raceDeadline(
          timers,
          s.poolEndTimeoutS * 1000,
          Promise.resolve().then(() => endPool(s.poolEndTimeoutS)),
        );
        poolMs = Math.round(clock.monotonic() - at);
        poolClosed = ended !== "timeout";
        poolReason = poolClosed ? "clean" : "timeout";
      } catch (err) {
        poolReason = "threw";
        poolErrorClass = className(err);
      }
    }
    log("serve.stopped", {
      signal,
      drained,
      flushed,
      poolClosed,
      poolReason,
      poolMs,
      forced,
      entryClosed,
      flushFailed,
      ...(poolErrorClass === undefined ? {} : { poolErrorClass }),
    });
    return { drained, flushed, poolClosed };
  }

  const service: McpService = {
    async handle(req, info) {
      let sourceKey: string | undefined;
      try {
        sourceKey = sourceKeyFor(req, info, profile.clientIpHeader);
        const url = URL.parse(req.url);
        // F4: Bun hands over a bare path when it cannot build an absolute URL
        // (HTTP/1.0 with no Host, or a Host that does not parse). With
        // a host check it is that check's refusal on every face; without one,
        // the profile's 404 (refusal bucket charged, as step 4), never a 500
        // and never handed on, even when passUnknown.
        if (url === null) {
          if (hc !== false) {
            hostRefusedLog(req, sourceKey, "unroutable");
            return unroutableRefusal(hc, req);
          }
          return refused(req.method, sourceKey) ?? bodies.notFound(profile.bodies.notFound);
        }
        // acceptCredentials decides the face: no static bearer is the public one.
        const faces = o.acceptCredentials?.(req, info) ?? ALL_FACES;
        const answer = methodAnswer(req.method);
        const onMcp = url.pathname === profile.mcpPath;
        // 2: the private face checks Host/Origin before anything else, a
        // 405-first answer excepted.
        if (!(onMcp && answer === "405-first")) {
          const r = hostRefusal(req, faces, 2, sourceKey);
          if (r) return r;
        }
        // 1 and 5
        if (onMcp) return await mcp(req, url, sourceKey, faces, answer);
        // 3
        const auth = await authRoute(req, url, sourceKey);
        if (auth !== undefined) return auth;
        // 4
        if (profile.passUnknown) return null;
        return refused(req.method, sourceKey) ?? bodies.notFound(profile.bodies.notFound);
      } catch (err) {
        try {
          log("serve.uncaught", {
            method: req.method,
            ...(sourceKey === undefined ? {} : { sourceKey }),
            errorClass: className(err),
            error: err,
          });
        } catch {
          // The 500 is the point.
        }
        return bodies.internal(profile.bodies.internal);
      }
    },

    shutdown(opts) {
      // Idempotent: SIGTERM then SIGINT share one shutdown.
      stopping ??= stop(opts);
      return stopping;
    },
  };
  return Object.freeze(service);
}
