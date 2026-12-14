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
import { isRecord } from "../internal/slice.ts";
import type { RequestContext } from "./call.ts";
import { className } from "./errors.ts";
import {
  type Caller,
  type CallRecord,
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
 * Methods that read nothing a scope guards. Listings only show what the
 * registration seam kept for this caller; completion only reaches prompts
 * and templates the caller kept.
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

/** Methods that read one resource by `params.uri`, and what their record is named. */
const URI_READS: Readonly<Record<string, "resource" | "skill" | "directory">> = {
  "resources/read": "resource",
  "skills/get": "skill",
  "resources/directory/read": "directory",
};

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
export function templatePrefix(template: ResourceTemplate): string | null {
  const text = template.uriTemplate.toString();
  const at = text.indexOf("{");
  const literal = at < 0 ? text : text.slice(0, at);
  if (/^[a-z][a-z0-9+.-]*:\/\/$/i.test(literal)) return literal.toLowerCase();
  return canonicalUri(literal);
}

/** A registrar as the gate overrides it: any arguments in, an entry that can be removed out. */
type Register = (...args: unknown[]) => { remove(): void };

export interface GateOptions {
  toolScopes: ToolScopes;
  caller: Caller;
  clock: Clock;
  log: LogEvent;
  record: (r: CallRecord) => void;
  wiring: UsageWiring | null;
  ctx: RequestContext;
}

export interface Gate {
  wrap(
    method: string,
    handler: (input: unknown, reqCtx: unknown) => Promise<unknown>,
    paramsForm: boolean,
  ): (input: unknown, reqCtx: unknown) => Promise<unknown>;
}

/**
 * Installs the gate on `server`: overrides `registerResource` and
 * `registerPrompt` so an entry the caller may not read is removed at once
 * (every list, read and completion then fails closed, and a denied entry
 * answers exactly like a missing one), and returns the wrapper the call seam
 * puts around every request handler but `tools/call`.
 */
export function installGate(server: McpServer, o: GateOptions): Gate {
  const unscopedSeen = new Set<string>();
  const refusedMethods = new Set<string>();
  /** Registered resources and templates, so a read is recorded under the name it was registered with. */
  const readable: { name: string; covers: (uri: string) => boolean }[] = [];

  const registerResource = server.registerResource.bind(server) as Register;
  server.registerResource = ((name: string, uriOrTemplate: unknown, ...rest: unknown[]) => {
    const entry = registerResource(name, uriOrTemplate, ...rest);
    // The SDK's registerResource threw already on anything but a string or a template.
    const template = typeof uriOrTemplate === "string" ? null : (uriOrTemplate as ResourceTemplate);
    const prefix =
      template === null ? canonicalUri(uriOrTemplate as string) : templatePrefix(template);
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
      if (PASS_THROUGH.has(method) || method.startsWith("notifications/")) return handler;
      const read = URI_READS[method];
      if (read !== undefined) {
        return async (input, reqCtx) => {
          const params = paramsForm ? input : isRecord(input) ? input.params : undefined;
          const uri = isRecord(params) && typeof params.uri === "string" ? params.uri : "";
          // An unparsable URI is the SDK's to refuse (its invalid-URI error).
          if (canonicalUri(uri) !== null && !canReadResource(o.toolScopes, o.caller, uri)) {
            recordRead(nameFor(read, uri), uri, false, "ResourceDenied", 0);
            throw new ResourceNotFoundError(uri);
          }
          const started = o.clock.monotonic();
          try {
            const result = await handler(input, reqCtx);
            recordRead(nameFor(read, uri), uri, true, null, o.clock.monotonic() - started);
            return result;
          } catch (err) {
            recordRead(
              nameFor(read, uri),
              uri,
              false,
              className(err),
              o.clock.monotonic() - started,
            );
            throw err;
          }
        };
      }
      if (method === "prompts/get") {
        return async (input, reqCtx) => {
          const params = isRecord(input) ? input.params : undefined;
          const name = isRecord(params) && typeof params.name === "string" ? params.name : "";
          const tool = `prompt:${name.slice(0, 64)}`;
          if (!canGetPrompt(o.toolScopes, o.caller, name)) {
            recordRead(tool, null, false, "PromptDenied", 0);
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Prompt ${name} not found`);
          }
          const started = o.clock.monotonic();
          try {
            const result = await handler(input, reqCtx);
            recordRead(tool, null, true, null, o.clock.monotonic() - started);
            return result;
          } catch (err) {
            recordRead(tool, null, false, className(err), o.clock.monotonic() - started);
            throw err;
          }
        };
      }
      // Unknown to rootstock: refused, so new SDK surface is opt-in, never silent.
      return async () => {
        if (!refusedMethods.has(method)) {
          refusedMethods.add(method);
          o.log("serve.method_refused", { method });
        }
        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Method not found");
      };
    },
  };

  function unscoped(kind: "resource" | "prompt", name: string): void {
    const key = `${kind}\u0000${name}`;
    if (unscopedSeen.has(key)) return;
    unscopedSeen.add(key);
    o.log("serve.resource_unscoped", { kind, name });
  }

  function registeredName(uri: string): string {
    const canonical = canonicalUri(uri);
    if (canonical === null) return "unknown";
    return readable.find((r) => r.covers(canonical))?.name ?? "unknown";
  }

  function nameFor(kind: "resource" | "skill" | "directory", uri: string): string {
    if (kind === "skill") return "skills/get";
    if (kind === "directory") return "resources/directory/read";
    return `resource:${registeredName(uri).slice(0, 64)}`;
  }

  function recordRead(
    tool: string,
    uri: string | null,
    ok: boolean,
    errorClass: string | null,
    durationMs: number,
  ): void {
    const w = o.wiring;
    if (w === null || w.sinks.length === 0) return;
    o.record({
      stage: errorClass?.endsWith("Denied") ? "refused" : "handler",
      caller: o.caller.name,
      onBehalfOf: o.ctx.delegated.onBehalfOf,
      turnId: o.ctx.delegated.turnId,
      tool,
      args: w.keepArgs && uri !== null ? { uri } : {},
      durationMs: Math.round(durationMs),
      ok,
      errorClass,
      errorMessage: null,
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
