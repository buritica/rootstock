// What createMcpService hands the SDK's McpServer besides the app's own
// options: cache hints for the 2026-07-28 revision and a logger (0.33.0).

import { configError, isNonNegativeInteger } from "./errors.ts";
import type { LogEvent } from "./types.ts";

/** The methods whose 2026-07-28 results carry `ttlMs`; `server/discover` is left out on purpose (per-caller instructions). */
const CACHEABLE = [
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
] as const;

export type CacheableMethod = (typeof CACHEABLE)[number];

export type CacheHints = Readonly<Partial<Record<CacheableMethod, { ttlMs: number }>>>;

export interface CacheHintOptions {
  /**
   * `ttlMs` for the cacheable results of the 2026-07-28 revision, per method;
   * always `cacheScope: "private"` (answers depend on the caller's token).
   * Absent: the SDK's default, 0 (0.33.0). See `RECOMMENDED_CACHE_HINTS`.
   */
  cacheHints?: CacheHints;
}

/** What changes only on deploy five minutes, resource listings and reads one; every entry is private. */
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

/**
 * SDK 2.5.0 server diagnostics, to the service's log (2.4.0 ignores the
 * option). The HTTP handler keeps the SDK's default: its one diagnostic is a
 * startup note on JSON responses, which would move every app's log goldens.
 */
export function sdkLogger(log: LogEvent) {
  return {
    warn: (...args: unknown[]) => log("serve.sdk_warning", { message: sdkText(args) }),
  };
}

/** The options every per-request server shares; the hints are checked here, once. */
export function sdkServerOptions(o: CacheHintOptions, log: LogEvent) {
  const cacheHints = sdkCacheHints(o.cacheHints);
  return { logger: sdkLogger(log), ...(cacheHints === undefined ? {} : { cacheHints }) };
}
