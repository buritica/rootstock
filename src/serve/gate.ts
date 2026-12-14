// The gate on every MCP request other than `tools/call` (0.33.0). The call
// seam (call.ts) overrides `setRequestHandler` and hands every other method
// here: a method that reads nothing a scope guards passes through, the ones
// that read a resource or a prompt check the caller first (a denial answers
// exactly like a missing entry), and any method rootstock does not know is
// refused, so a handler an SDK upgrade adds cannot serve unguarded data.

import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  type ResourceTemplate,
} from "@modelcontextprotocol/server";
import { isRecord, safeHook } from "../internal/slice.ts";
import type { RequestContext } from "./call.ts";
import { className, clientFacing, errorMessage, safeLog } from "./errors.ts";
import {
  type Caller,
  type CallRecord,
  type CallStage,
  type Clock,
  canGetPrompt,
  canonicalUri,
  canReadResource,
  type LogEvent,
  resourceScope,
  type ToolScopes,
  type UsageWiring,
} from "./types.ts";

/**
 * Methods that need no scope of their own. The gate still drops every listed
 * resource, template, prompt and skill the caller may not read (`LISTINGS`),
 * and completes only for a prompt or template the caller may use: an app's own
 * handler or a renamed entry never went through the registration seam.
 */
export const PASS_THROUGH: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
  "completion/complete",
  "logging/setLevel",
  "subscriptions/listen",
  "skills/list",
]);

type Entry = Readonly<Record<string, unknown>>;

/** A field of an answer that lists entries, and whether the caller may see one of them. */
interface Listing {
  field: string;
  readable: (e: Entry, reg: ToolScopes, caller: Caller) => boolean;
}

const byUri: Listing["readable"] = (e, reg, caller) =>
  typeof e.uri === "string" && canReadResource(reg, caller, e.uri);

/** Every listing but `tools/list`, whatever registered or wrote its entries. */
const LISTINGS: ReadonlyMap<string, Listing> = new Map<string, Listing>([
  ["resources/list", { field: "resources", readable: byUri }],
  ["skills/list", { field: "skills", readable: byUri }],
  [
    "resources/templates/list",
    {
      field: "resourceTemplates",
      readable: (e, reg, caller) =>
        typeof e.uriTemplate === "string" && canReadTemplate(reg, caller, e.uriTemplate),
    },
  ],
  [
    "prompts/list",
    {
      field: "prompts",
      readable: (e, reg, caller) => typeof e.name === "string" && canGetPrompt(reg, caller, e.name),
    },
  ],
]);

interface UriRead {
  /** The record's name: the method, or `resource:<registered name>` when null. */
  tool: string | null;
  /** What the SDK answers for an entry that is not there; a denial answers the same. */
  missing: (uri: string) => Error;
  /** The part of the answer that lists further entries. */
  lists?: Listing;
}

const invalidParams = (message: string) =>
  new ProtocolError(ProtocolErrorCode.InvalidParams, message);

/** Methods that read one resource by `params.uri`. */
const URI_READS: ReadonlyMap<string, UriRead> = new Map<string, UriRead>([
  ["resources/read", { tool: null, missing: (uri) => new ResourceNotFoundError(uri) }],
  [
    "skills/get",
    { tool: "skills/get", missing: (uri) => invalidParams(`No skill is served at ${uri}`) },
  ],
  [
    "resources/directory/read",
    {
      tool: "resources/directory/read",
      missing: (uri) => invalidParams(`${uri} is not a directory resource`),
      lists: { field: "resources", readable: byUri },
    },
  ],
]);

/** The generic answer to a throw rootstock does not show the client: never its message. */
export const seamFault = () => new ProtocolError(ProtocolErrorCode.InternalError, "Internal error");

/** The `_meta` keys a call record may keep (opt-in, `UsageWiring.keepRequestMeta`). */
export const REQUEST_META_KEYS = [
  // SEP-2817, a DRAFT: client-asserted audit context (userIntent, invocationReason, model, turnId).
  "io.modelcontextprotocol/aiInvocation",
  // SEP-414: OpenTelemetry trace context.
  "traceparent",
  "tracestate",
] as const;

/** The most JSON bytes the kept request metadata may take; past it, only `{ truncated: true }`. */
export const REQUEST_META_MAX_BYTES = 2048;

/** The reserved `extra` key the seam writes the request metadata under. */
export const REQUEST_META_EXTRA_KEY = "requestMeta";

/**
 * The `_meta` fields a call record keeps, or undefined. Only when the wiring
 * keeps both arguments and request metadata: `userIntent` is the user's prose.
 */
export function requestMetaOf(
  request: unknown,
  wiring: UsageWiring | null,
): Readonly<Record<string, unknown>> | undefined {
  if (wiring?.keepRequestMeta !== true || !wiring.keepArgs) return undefined;
  const params = isRecord(request) ? request.params : undefined;
  const meta = isRecord(params) ? params._meta : undefined;
  if (!isRecord(meta)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const key of REQUEST_META_KEYS) {
    if (Object.hasOwn(meta, key) && meta[key] !== undefined) kept[key] = meta[key];
  }
  if (Object.keys(kept).length === 0) return undefined;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(kept));
  } catch {
    return { truncated: true };
  }
  return bytes > REQUEST_META_MAX_BYTES ? { truncated: true } : kept;
}

/** The handler's `setExtra` value with the seam's own keys beside it; the seam's key wins. */
export function withSeamExtra(
  extra: Readonly<Record<string, unknown>> | undefined,
  requestMeta: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | null {
  if (requestMeta === undefined) return extra ?? null;
  return { ...(extra ?? {}), [REQUEST_META_EXTRA_KEY]: requestMeta };
}

/**
 * The literal start of a resource template's URI (everything before its
 * first expression), canonicalised, or null when there is none to check.
 */
export function templatePrefix(text: string): string | null {
  const at = text.indexOf("{");
  const literal = at < 0 ? text : text.slice(0, at);
  if (/^[a-z][a-z0-9+.-]*:\/\/$/i.test(literal)) return literal.toLowerCase();
  return canonicalUri(literal);
}

function canReadTemplate(reg: ToolScopes, caller: Caller, text: string): boolean {
  const prefix = templatePrefix(text);
  return prefix !== null && canReadResource(reg, caller, prefix);
}

/** A registrar as the gate overrides it: any arguments in, an entry that can be removed out. */
type Register = (...args: unknown[]) => { remove(): void };

export interface GateOptions {
  toolScopes: ToolScopes;
  caller: Caller;
  clock: Clock;
  /** The app's own log function: lines said once are remembered per function. */
  log: LogEvent;
  record: (r: CallRecord) => void;
  wiring: UsageWiring | null;
  ctx: RequestContext;
  /** The profile's `toolThrow: "generic"`: a throw's message never reaches the client. */
  genericThrow: boolean;
  classOf: (err: unknown) => string;
  timedOut: () => boolean;
  /** Sees the promise of each read, listing and completion as it starts, like a tool call's. */
  onCall?: ((call: Promise<unknown>) => void) | undefined;
}

type Handler = (input: unknown, reqCtx: unknown) => Promise<unknown>;

export interface Gate {
  wrap(method: string, handler: Handler, paramsForm: boolean): Handler;
}

/** How one gated read ended, for its record. */
interface Outcome {
  stage: CallStage;
  errorClass: string | null;
  errorMessage: string | null;
  durationMs: number;
}

/**
 * Lines already said, per log function: an HTTP server is built per request,
 * so a Set on the server would repeat a misconfigured entry's line forever.
 */
const said = new WeakMap<LogEvent, Set<string>>();
/** Past this many distinct lines nothing more is said, so names made per caller cannot grow it. */
const SAID_MAX = 1000;

/**
 * Installs the gate on `server`: overrides `registerResource` and
 * `registerPrompt` so an entry the caller may not read is removed at once
 * (every list, read and completion then fails closed, and a denied entry
 * answers exactly like a missing one), and returns the wrapper the call seam
 * puts around every request handler but `tools/call`.
 */
export function installGate(server: McpServer, o: GateOptions): Gate {
  const log = safeLog(o.log);
  /** Registered resources and templates, so a read is recorded under the name it was registered with. */
  const readable: { name: string; covers: (uri: string) => boolean }[] = [];

  const registerResource = server.registerResource.bind(server) as Register;
  server.registerResource = ((name: string, uriOrTemplate: unknown, ...rest: unknown[]) => {
    const entry = registerResource(name, uriOrTemplate, ...rest);
    // The SDK's registerResource threw already on anything but a string or a template.
    const template = typeof uriOrTemplate === "string" ? null : (uriOrTemplate as ResourceTemplate);
    const prefix =
      template === null
        ? canonicalUri(uriOrTemplate as string)
        : templatePrefix(template.uriTemplate.toString());
    if (prefix === null || !canReadResource(o.toolScopes, o.caller, prefix)) {
      entry.remove();
      if (prefix === null || resourceScope(o.toolScopes, prefix) === undefined)
        unscoped("resource", name);
      return entry;
    }
    readable.push({
      name,
      covers: (uri) =>
        template === null ? uri === prefix : template.uriTemplate.match(uri) !== null,
    });
    return entry;
  }) as typeof server.registerResource;

  const registerPrompt = server.registerPrompt.bind(server) as Register;
  server.registerPrompt = ((name: string, ...rest: unknown[]) => {
    const entry = registerPrompt(name, ...rest);
    if (!canGetPrompt(o.toolScopes, o.caller, name)) {
      entry.remove();
      if (o.toolScopes.prompts === undefined || !Object.hasOwn(o.toolScopes.prompts, name))
        unscoped("prompt", name);
    }
    return entry;
  }) as typeof server.registerPrompt;

  return {
    wrap(method, handler, paramsForm) {
      const listed = LISTINGS.get(method);
      if (listed !== undefined)
        return masked(method, async (...args) => keepReadable(await handler(...args), listed));
      const paramsOf = (input: unknown) => {
        const params = paramsForm ? input : isRecord(input) ? input.params : undefined;
        return isRecord(params) ? params : {};
      };
      if (method === "completion/complete") {
        return masked(method, async (input, reqCtx) => {
          mayComplete(paramsOf(input).ref);
          return handler(input, reqCtx);
        });
      }
      if (PASS_THROUGH.has(method) || method.startsWith("notifications/")) return handler;
      const read = URI_READS.get(method);
      if (read !== undefined) {
        return async (input, reqCtx) => {
          const { uri: given } = paramsOf(input);
          const uri = typeof given === "string" ? given : "";
          const call = {
            tool: read.tool ?? `resource:${registeredName(uri).slice(0, 64)}`,
            args: { uri },
          };
          // An unparsable URI is the SDK's to refuse (its invalid-URI error).
          if (canonicalUri(uri) !== null && !canReadResource(o.toolScopes, o.caller, uri)) {
            refuse(call, "ResourceDenied");
            throw read.missing(uri);
          }
          return recorded(call, async () => {
            const result = await handler(input, reqCtx);
            return read.lists === undefined ? result : keepReadable(result, read.lists);
          });
        };
      }
      if (method === "prompts/get") {
        return async (input, reqCtx) => {
          const { name: given } = paramsOf(input);
          const name = typeof given === "string" ? given : "";
          const call = { tool: `prompt:${name.slice(0, 64)}`, args: {} };
          if (!canGetPrompt(o.toolScopes, o.caller, name)) {
            refuse(call, "PromptDenied");
            throw invalidParams(`Prompt ${name} not found`);
          }
          return recorded(call, () => handler(input, reqCtx));
        };
      }
      // Unknown to rootstock: refused, so new SDK surface is opt-in, never silent.
      return async () => {
        sayOnce("serve.method_refused", { method });
        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Method not found");
      };
    },
  };

  function sayOnce(event: string, fields: Readonly<Record<string, string>>): void {
    const lines = said.get(o.log) ?? new Set<string>();
    said.set(o.log, lines);
    const key = JSON.stringify([event, o.toolScopes.id, fields]);
    if (lines.has(key) || lines.size >= SAID_MAX) return;
    lines.add(key);
    log(event, fields);
  }

  function unscoped(kind: "resource" | "prompt", name: string): void {
    sayOnce("serve.resource_unscoped", { kind, name });
  }

  function registeredName(uri: string): string {
    const canonical = canonicalUri(uri);
    if (canonical === null) return "unknown";
    try {
      return readable.find((r) => r.covers(canonical))?.name ?? "unknown";
    } catch {
      // The SDK's matcher refuses an over-long URI; its own read answers that.
      return "unknown";
    }
  }

  /** Throws what the SDK throws for a missing entry unless the caller may use the prompt or template `ref` names. */
  function mayComplete(ref: unknown): void {
    const { type, name, uri } = isRecord(ref) ? ref : {};
    if (type === "ref/prompt" && typeof name === "string") {
      if (!canGetPrompt(o.toolScopes, o.caller, name))
        throw invalidParams(`Prompt ${name} not found`);
    } else if (typeof uri !== "string" || !canReadTemplate(o.toolScopes, o.caller, uri)) {
      throw invalidParams(`Resource template ${uri} not found`);
    }
  }

  /** `result` without the entries the caller may not read, whatever callback listed them. */
  function keepReadable(result: unknown, { field, readable: may }: Listing): unknown {
    if (!isRecord(result) || !Array.isArray(result[field])) return result;
    const entries: readonly unknown[] = result[field];
    return {
      ...result,
      [field]: entries.filter((e) => isRecord(e) && may(e, o.toolScopes, o.caller)),
    };
  }

  /** What the client sees of `err`: under "generic", an app's own throw is not shown. */
  function shown(err: unknown): unknown {
    const own = err instanceof ProtocolError || clientFacing(err);
    return o.genericThrow && !own ? seamFault() : err;
  }

  function logThrow(method: string, err: unknown): void {
    log("serve.request_threw", {
      method,
      errorClass: className(err),
      message: errorMessage(err),
    });
  }

  /** A listing or completion: not recorded, so a throw hidden from the client is logged. */
  function masked(method: string, handler: Handler): Handler {
    return (input, reqCtx) => {
      const running = (async () => {
        try {
          return await handler(input, reqCtx);
        } catch (err) {
          const answer = shown(err);
          if (answer !== err) logThrow(method, err);
          throw answer;
        }
      })();
      safeHook(o.onCall, running);
      return running;
    };
  }

  type Read = { tool: string; args: Readonly<Record<string, string>> };

  function recorded(call: Read, run: () => Promise<unknown>): Promise<unknown> {
    const started = o.clock.monotonic();
    const took = () => o.clock.monotonic() - started;
    const running = (async () => {
      try {
        const result = await run();
        record(call, {
          stage: "handler",
          errorClass: null,
          errorMessage: null,
          durationMs: took(),
        });
        return result;
      } catch (err) {
        record(call, {
          stage: "handler",
          errorClass: o.classOf(err),
          errorMessage: errorMessage(err),
          durationMs: took(),
        });
        const answer = shown(err);
        // With no sink the record is never built: log it, or nobody sees it.
        if (answer !== err && !recording()) logThrow(call.tool, err);
        throw answer;
      }
    })();
    safeHook(o.onCall, running);
    return running;
  }

  function refuse(call: Read, errorClass: string): void {
    record(call, { stage: "refused", errorClass, errorMessage: null, durationMs: 0 });
  }

  function recording(): boolean {
    return o.wiring !== null && o.wiring.sinks.length > 0;
  }

  function record(call: Read, outcome: Outcome): void {
    const w = o.wiring;
    if (w === null || !recording()) return;
    const errorClass = o.timedOut() ? "DeadlineExceeded" : outcome.errorClass;
    o.record({
      stage: outcome.stage,
      caller: o.caller.name,
      onBehalfOf: o.ctx.delegated.onBehalfOf,
      turnId: o.ctx.delegated.turnId,
      tool: call.tool,
      args: w.keepArgs ? call.args : {},
      durationMs: Math.round(outcome.durationMs),
      ok: errorClass === null,
      errorClass,
      errorMessage: outcome.errorMessage,
      resultIds: null,
      phases: null,
      tokens: null,
      costUsd: null,
      costNote: null,
      outputText: null,
      extra: null,
      serverSha: w.serverSha,
      clientUa: o.ctx.client.ua,
      mcpProtocol: o.ctx.client.mcpProtocol,
    });
  }
}
