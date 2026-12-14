// The types every W5 subpath shares (`serve`, `serve/auth`, `usage`) and the
// three pure scope functions. This file imports nothing: `serve/auth` and
// `usage` load it directly, so it must load without any peer installed.

/** Wall clock (`now`, epoch ms) and a monotonic one (`monotonic`, ms) for durations. */
export interface Clock {
  now(): number;
  monotonic(): number;
}
/** Schedules `fn` after `ms`; returns its cancel. */
export interface Timers {
  set(ms: number, fn: () => void): () => void;
}
/** uuid v4 text. */
export type RandomId = () => string;
export type LogEvent = (event: string, fields: Readonly<Record<string, unknown>>) => void;

export interface Caller {
  /** At most 64 characters. */
  readonly name: string;
  readonly kind: "oauth" | "bearer" | "local" | "none";
  /** Already expanded through `expandScopes`. */
  readonly scopes: ReadonlySet<string>;
  readonly claims?: Readonly<Record<string, unknown>>;
}

export interface ToolScopes {
  readonly id: string;
  /** tool → the scope it requires. */
  readonly tools: Readonly<Record<string, string>>;
  /** scope → the scopes it grants, itself included. */
  readonly implies: Readonly<Record<string, readonly string[]>>;
  /**
   * URI prefix → the scope that reads resources under it (0.33.0). Each
   * prefix is a parsable URL ending in "/" (or a bare scheme like
   * "skill://"), compared after URL canonicalisation; the longest matching
   * prefix wins, and covers its own URL without the "/" too. A URI whose
   * percent-escapes hide a narrower prefix needs that prefix's scope as well. Absent: no resource is served at all (a registered resource
   * or template is removed). Skills (`serve`'s `skills` option) are resources
   * under their base URI, "skill://" by default.
   */
  readonly resources?: Readonly<Record<string, string>>;
  /** Prompt name → the scope that lists and gets it (0.33.0). Absent: no prompt is served. */
  readonly prompts?: Readonly<Record<string, string>>;
}

export interface Usage {
  model: string;
  input: number;
  output: number;
  estimated?: boolean;
}

/**
 * handler: a tool handler ran. rejected: the SDK refused before any handler
 * (unknown tool, invalid params). refused: rootstock refused before the SDK
 * (turn budget, per-tool bucket, concurrency, scope guard).
 */
export type CallStage = "handler" | "rejected" | "refused";

export interface CallRecord {
  stage: CallStage;
  caller: string;
  onBehalfOf: string | null;
  turnId: string | null;
  tool: string;
  /** The handler's setArgs value, else the raw arguments, else {}. */
  args: Readonly<Record<string, unknown>>;
  durationMs: number;
  ok: boolean;
  errorClass: string | null;
  /** Only for sinks that ask for it; never stored by the Postgres call log. */
  errorMessage: string | null;
  resultIds: unknown | null;
  phases: Readonly<Record<string, number>> | null;
  tokens: Readonly<Record<string, { input: number; output: number }>> | null;
  costUsd: string | null;
  costNote: string | null;
  outputText: string | null;
  extra: Readonly<Record<string, unknown>> | null;
  serverSha: string | null;
  clientUa: string | null;
  mcpProtocol: string | null;
}

export interface CallSink {
  record(r: CallRecord): void;
  onRegister?(tool: string): void;
  idle?(): Promise<void>;
}

export interface UsageWiring {
  sinks: readonly CallSink[];
  keepArgs: boolean;
  keepOutput: boolean;
  /**
   * Built by `usage` from the runs prices (serve cannot import `runs`). Called once per call, only when it
   * metered tokens; no prices → costUsd null, costNote "unpriced:<models>" (models sorted). costUsd is a
   * decimal string. The seam guards it: a throw records costUsd null, costNote "price_failed" and logs
   * `usage.price_failed`, never failing the call.
   */
  price: (
    tokens: Readonly<Record<string, { input: number; output: number }>>,
    estimated: boolean,
  ) => { costUsd: string | null; costNote: string | null };
  /**
   * `usage`'s errorClassOf: `classify` first (the seam passes the service's classifyError hook), then the
   * generic walk; never a message. The seam guards it: a throw records "unreadable error".
   */
  errorClassOf: (err: unknown, classify?: (err: unknown) => string | undefined) => string;
  spend: SpendCharger | null;
  serverSha: string | null;
  /**
   * Keep the request's `_meta` audit and trace keys (SEP-2817's draft
   * `io.modelcontextprotocol/aiInvocation`, `traceparent`, `tracestate`) on
   * each tool call's record, under `extra.requestMeta`, at most 2048 JSON
   * bytes. Only together with `keepArgs`. Absent or false: none (0.33.0).
   */
  keepRequestMeta?: boolean;
}

export interface SpendCharger {
  forCaller(key: string): { assertWithin(): Promise<void>; record(u: Usage): Promise<void> };
  /**
   * Resolves once every write issued so far has settled (rev 3.4, optional).
   * Shutdown waits for it within `flushMs`, before the pool ends, so a call
   * metered just before SIGTERM still reaches the store.
   */
  idle?(): Promise<void>;
}

/** One feedback report as a `FeedbackStore` receives it (serve's feedback tool, 0.33.0). */
export interface FeedbackInput {
  caller: string;
  onBehalfOf: string | null;
  turnId: string | null;
  clientUa: string | null;
  /** The user's own words. Never empty; U+0000 removed. */
  feedback: string;
  /** The agent's notes on what the feedback is about, or null. */
  agentContext: string | null;
}

/**
 * Where feedback reports go. `record` resolves once the report is stored, with
 * its id. One that outlives the request deadline may still store it after the
 * agent heard an error, so a retried report can be there twice.
 */
export interface FeedbackStore {
  record(input: FeedbackInput): Promise<{ id: string }>;
}

export interface StoppableServer {
  stop(force?: boolean): Promise<void> | void;
  pending(): number;
}

/**
 * How `mcpPath` answers a method other than POST (contract §3.2 step 1).
 * "405-first": the 405 before auth. "auth-then-405": auth (steps 5.1–5.7), then the 405.
 * "auth-then-entry": auth, then the SDK entry with no body (5.8 and 5.9 skipped); its answer passes through untouched.
 */
export type MethodAnswer = "405-first" | "auth-then-405" | "auth-then-entry";

/**
 * Every field but the optional switches added after 0.16.0 is required: a
 * profile states each consumer's behaviour, never a default. Each optional
 * switch, absent, keeps 0.16.0's behaviour.
 */
export interface ServeProfile {
  id: string;
  /** "/mcp" */
  mcpPath: string;
  /** "other" = every method but GET and POST, HEAD included. */
  methods: { get: MethodAnswer; other: MethodAnswer };
  /** true: return null for paths the service does not own. */
  passUnknown: boolean;
  /** Matched with startsWith. */
  authPrefixes: { api: readonly string[]; wellKnown: readonly string[] };
  /** Which SDK entry serves `mcpPath`. */
  entry:
    | { kind: "transport"; json: true } // WebStandardStreamableHTTPServerTransport, enableJsonResponse; a 2026-07-28 request goes to createMcpHandler (modern-only, JSON responses)
    | { kind: "handler"; legacy: "stateless" }; // createMcpHandler, SSE responses, also serves 2026-07-28 requests
  /** Bytes; over → bodies.tooLarge. null: no rootstock cap (the server's own cap is the only one). */
  bodyLimit: Readonly<Record<Caller["kind"], number | null>>;
  deadlineMs: number | null;
  unknownTool: "isError" | "protocolError";
  /**
   * What the client sees when a tool's handler throws (F5). "message": the
   * SDK's `isError` result with the error's message as its text (a database
   * driver's message can carry SQL and parameters). "generic": the labeled
   * error `{"error":"<tool> failed"}` with `isError: true`. Either way the
   * CallRecord keeps the thrown message (and its class, as classified). A
   * ProtocolError the handler throws is not rewritten: its message reaches
   * the client as written, including one rethrown from an upstream server.
   */
  toolThrow: "message" | "generic";
  requireCaller: boolean;
  /** Base scopes for every OAuth caller. */
  oauthScopes: readonly string[];
  hostCheck:
    | false
    | {
        hosts: {
          list: readonly string[];
          whenEmpty: "allow-all" | "loopback-only";
          match: "hostname" | "exact";
          loopback: "union" | "none";
        };
        origins: {
          list: readonly string[];
          whenEmpty: "allow-all" | "same-as-hosts";
          absent: "allow";
        };
        refusal: "sdk-403" | "404-text";
        appliesTo: "mcp" | "all-but-public-auth";
      };
  delegated:
    | false
    | {
        clients: readonly string[];
        onBehalfOf: { header: string; shape: RegExp };
        turnId: { header: string; shape: RegExp };
      };
  /** null: socket address only. */
  clientIpHeader: string | null;
  /** Response bytes that differ per consumer. */
  bodies: {
    unauthorizedNoSub: "jsonrpc-401" | "empty-401";
    /**
     * The verifier could not get the JWKS: an HTTP error, an empty set, or
     * the auth server unreachable (network error or timeout; 0.13.1).
     */
    jwksFailure: "503-retry" | "500-empty" | "jsonrpc-500";
    notFound: "empty-no-store" | "text-not-found" | "json-not-found";
    internal: "empty-500" | "json-500" | "text-500";
    /** The SDK's text with the profile's limit. */
    tooLarge: "jsonrpc-413";
    parseError: "empty-400" | "jsonrpc-400";
  };
  /** serve.* event → the consumer's name; identity when absent. */
  logNames: Readonly<Record<string, string>>;
  /**
   * true: the lines an MCP-path exchange writes (`serve.request`,
   * `serve.request_failed`, `serve.bad_request`, `serve.unauthorized`,
   * `serve.auth_threw`, `serve.scope_resolve_failed`,
   * `serve.delegated_header_ignored`, `serve.tool_threw`, and its
   * `serve.rate_limited` for the refusal and serving buckets and
   * `serve.host_refused` at step 5) carry `requestId`,
   * the id the tools see as `ctx.requestId`, minted as the exchange starts
   * so a refusal's line has one too. Both of the last two are throttled, so
   * their id is the logged request's. A host refusal at step 2 or of an
   * unroutable request has none. Absent or false: no requestId on any line
   * (0.16.0). Added in 0.17.0.
   */
  logRequestId?: boolean;
  /**
   * Milliseconds the JWKS route's answer is kept in memory (each
   * `authPrefixes.api` prefix + `jwks`, GET only). 0 or absent: every hit
   * reaches the auth layer (0.16.0). Above 0: one upstream read per TTL,
   * concurrent misses share that read (a read in flight for
   * min(max(TTL, 1 s), 10 s) is not joined: the next miss starts a fresh
   * one and logs `serve.jwks_read_abandoned`), an answer other than a 200
   * (or one that sets a cookie or varies on origin or cookie) is never kept,
   * and each 200 served goes out with
   * `Cache-Control: public, max-age=<floor(TTL left / 1000)>`, so a TTL under
   * 1000 ms always sends `max-age=0`. The shared read is a GET of the same
   * URL carrying only `Accept: application/json`, never the caller's
   * headers, and its `Set-Cookie` is never replayed. A request served from a
   * kept answer logs `serve.auth_request` with `cached: true`.
   *
   * A rotated key is visible to verifiers after at most this long. Until
   * then a token signed with the new key can be refused (`serve.auth_threw`)
   * by any verifier that refetches its JWKS through this route, this
   * service's own included: keep it short (60 000 or less). An integer >= 0.
   * Added in 0.17.0.
   */
  jwksCacheMs?: number;
  shutdown: { drainMs: number; forceMs: number; poolEndTimeoutS: number; flushMs: number };
}

const ID = /^[a-z0-9][a-z0-9.-]*$/;

// Deliberately local: types.ts imports nothing (contract §1.3). The value
// printing matches internal/slice.ts's q(); isPlainRecord is stricter than its
// isRecord (plain objects only, so a Map or class instance is refused).
function configError(fn: string, detail: string, value: unknown): Error {
  let got: string;
  if (typeof value === "number" && !Number.isFinite(value)) got = String(value);
  else {
    try {
      got = JSON.stringify(value);
    } catch {
      got = typeof value === "bigint" ? `${value}n` : "an unserializable value";
    }
  }
  return Object.assign(new Error(`rootstock serve: ${fn}(): ${detail} — got ${got}`), {
    code: "ERR_ROOTSTOCK_SERVE_CONFIG",
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isScope = (s: unknown): s is string => typeof s === "string" && s.length > 0;

/**
 * A frozen copy of `t`. Refuses (ERR_ROOTSTOCK_SERVE_CONFIG) an id outside
 * `/^[a-z0-9][a-z0-9.-]*$/`, a tool without a scope, an `implies` entry that
 * does not list its own scope, and an implied scope that is not itself a key
 * of `implies`. Every key, `__proto__` included, is kept as an own data
 * property (Object.fromEntries), and the checks run against the copy returned.
 */
export function defineToolScopes(t: ToolScopes): ToolScopes {
  const fail = (detail: string, value: unknown) => configError("defineToolScopes", detail, value);
  if (!isPlainRecord(t)) throw fail("the registry must be an object", t);
  if (typeof t.id !== "string" || !ID.test(t.id)) throw fail(`id must match ${ID}`, t.id);
  if (!isPlainRecord(t.tools)) throw fail("tools must be an object", t.tools);
  if (!isPlainRecord(t.implies)) throw fail("implies must be an object", t.implies);
  const tools: Record<string, string> = Object.fromEntries(
    Object.entries(t.tools).map(([tool, scope]) => {
      if (!isScope(scope))
        throw fail(`tools[${JSON.stringify(tool)}] must be a non-empty string`, scope);
      return [tool, scope];
    }),
  );
  const implies: Record<string, readonly string[]> = Object.fromEntries(
    Object.entries(t.implies).map(([scope, granted]) => {
      if (!Array.isArray(granted) || !granted.every(isScope)) {
        throw fail(
          `implies[${JSON.stringify(scope)}] must be an array of non-empty strings`,
          granted,
        );
      }
      return [scope, Object.freeze([...granted])];
    }),
  );
  for (const [scope, granted] of Object.entries(implies)) {
    if (!granted.includes(scope)) {
      throw fail(
        `implies[${JSON.stringify(scope)}] must include ${JSON.stringify(scope)} itself`,
        granted,
      );
    }
    for (const g of granted) {
      if (!Object.hasOwn(implies, g)) {
        throw fail(
          `implies[${JSON.stringify(scope)}] grants ${JSON.stringify(g)}, which implies does not declare`,
          Object.keys(implies),
        );
      }
    }
  }
  // A tool's scope must be declared, or a typo leaves the tool callable by nobody, silently.
  for (const [tool, scope] of Object.entries(tools)) {
    if (!Object.hasOwn(implies, scope)) {
      throw fail(
        `tools[${JSON.stringify(tool)}] needs ${JSON.stringify(scope)}, which implies does not declare`,
        Object.keys(implies),
      );
    }
  }
  const scoped = (field: "resources" | "prompts", check?: (key: string) => void) => {
    const given = t[field];
    if (given === undefined) return undefined;
    if (!isPlainRecord(given)) throw fail(`${field} must be an object`, given);
    const out: Record<string, string> = {};
    for (const [key, scope] of Object.entries(given)) {
      if (!isScope(scope))
        throw fail(`${field}[${JSON.stringify(key)}] must be a non-empty string`, scope);
      if (!Object.hasOwn(implies, scope)) {
        throw fail(
          `${field}[${JSON.stringify(key)}] needs ${JSON.stringify(scope)}, which implies does not declare`,
          Object.keys(implies),
        );
      }
      check?.(key);
      out[check ? canonicalPrefix(key) : key] = scope;
    }
    return Object.freeze(out);
  };
  const resources = scoped("resources", (prefix) => {
    if (canonicalPrefixOrNull(prefix) === null) {
      throw fail(
        `resources[${JSON.stringify(prefix)}] must be a URL ending in "/" without needless percent-escapes, or a bare scheme like "skill://"`,
        prefix,
      );
    }
  });
  const prompts = scoped("prompts");
  return Object.freeze({
    id: t.id,
    tools: Object.freeze(tools),
    implies: Object.freeze(implies),
    ...(resources === undefined ? {} : { resources }),
    ...(prompts === undefined ? {} : { prompts }),
  });
}

const BARE_SCHEME = /^[a-z][a-z0-9+.-]*:\/\/$/;

/** A resource prefix in canonical form, or null when it is not one (no "/" end, unparsable). */
function canonicalPrefixOrNull(prefix: string): string | null {
  if (BARE_SCHEME.test(prefix.toLowerCase())) return prefix.toLowerCase();
  if (!prefix.endsWith("/")) return null;
  try {
    const canonical = new URL(prefix).toString();
    // An escape a handler would undo has one plain spelling: the prefix must use it.
    return canonical.endsWith("/") && uriForms(canonical)?.length === 1 ? canonical : null;
  } catch {
    return null;
  }
}

function canonicalPrefix(prefix: string): string {
  return canonicalPrefixOrNull(prefix) ?? prefix;
}

/** `uri` as the SDK looks it up (`new URL(uri).toString()`), or null when unparsable. */
export function canonicalUri(uri: string): string | null {
  try {
    return new URL(uri).toString();
  } catch {
    return null;
  }
}

/** How often one URI may be unescaped before it is refused. A real one needs one round at most. */
const UNESCAPE_ROUNDS = 4;

/**
 * `uri` as sent and as a handler that decodes it would see it: percent-escapes
 * of ASCII characters are undone and the dot segments that appear resolved,
 * until nothing changes. Escaped "?" and "#" stay, so a decoded path never
 * turns into a query. Null: unparsable, or escaped over and over.
 */
function uriForms(uri: string): readonly string[] | null {
  const forms: string[] = [];
  let next = canonicalUri(uri);
  for (let round = 0; next !== null && round <= UNESCAPE_ROUNDS; round++) {
    if (forms.includes(next)) return forms;
    forms.push(next);
    next = canonicalUri(
      next.replace(/%(?!23|3f)([0-7][0-9a-f])/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      ),
    );
  }
  return null;
}

/** The scope of the longest declared prefix of `canonical`; a prefix also covers itself without its "/". */
function scopeOfForm(reg: ToolScopes, canonical: string): string | undefined {
  let best: string | undefined;
  for (const prefix of Object.keys(reg.resources ?? {})) {
    const covers = canonical.startsWith(prefix) || `${canonical}/` === prefix;
    if (covers && (best === undefined || prefix.length > best.length)) best = prefix;
  }
  return best === undefined ? undefined : reg.resources?.[best];
}

/**
 * The scope a resource URI needs: the longest declared prefix of its
 * canonical form. Undefined when the URI is unparsable or no prefix covers it.
 */
export function resourceScope(reg: ToolScopes, uri: string): string | undefined {
  const canonical = canonicalUri(uri);
  return canonical === null ? undefined : scopeOfForm(reg, canonical);
}

/**
 * True when a prefix covers `uri` and the caller holds its scope, for the URI
 * as sent and as a handler that decodes it would read it: an escaped spelling
 * of a narrower prefix needs that prefix's scope too.
 */
export function canReadResource(reg: ToolScopes, caller: Caller, uri: string): boolean {
  const forms = uriForms(uri);
  return (
    forms?.every((form) => {
      const scope = scopeOfForm(reg, form);
      return scope !== undefined && caller.scopes.has(scope);
    }) ?? false
  );
}

/** True when the registry declares the prompt and the caller holds its scope. */
export function canGetPrompt(reg: ToolScopes, caller: Caller, name: string): boolean {
  const scope =
    reg.prompts !== undefined && Object.hasOwn(reg.prompts, name) ? reg.prompts[name] : undefined;
  return scope !== undefined && caller.scopes.has(scope);
}

/**
 * Every scope in `scopes` plus everything it grants, followed transitively.
 * A scope `implies` does not declare is kept as given and grants nothing more.
 */
export function expandScopes(reg: ToolScopes, scopes: Iterable<string>): ReadonlySet<string> {
  if (
    typeof scopes === "string" ||
    typeof (scopes as { [Symbol.iterator]?: unknown })?.[Symbol.iterator] !== "function"
  ) {
    throw configError(
      "expandScopes",
      "scopes must be an iterable of strings, not one string",
      scopes,
    );
  }
  const out = new Set<string>();
  const pending = [...scopes];
  for (let s = pending.pop(); s !== undefined; s = pending.pop()) {
    if (out.has(s)) continue;
    out.add(s);
    if (Object.hasOwn(reg.implies, s)) pending.push(...(reg.implies[s] ?? []));
  }
  return out;
}

/** True when `tool` is in the registry (own key) and the caller holds its scope. */
export function canCallTool(reg: ToolScopes, caller: Caller, tool: string): boolean {
  if (!Object.hasOwn(reg.tools, tool)) return false;
  const scope = reg.tools[tool];
  return scope !== undefined && caller.scopes.has(scope);
}
