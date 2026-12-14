// Log severity for the events `serve`, `serve/auth` and `usage` write, and
// for the `runner`, `runs`, `lock` and `queue` events a consumer forwards to
// the same log. The payloads carry no level (that would move consumers' log
// goldens); a sink that ships to a backend with severities asks
// `eventSeverity` instead.

/**
 * Events that mean an answer, a record or a send was lost, or that a lock
 * may still be held: a 500 the client got, a tool's failure seen by no sink,
 * server instructions a client should have had and did not get, a call
 * record, spend charge or run record that never reached its store, a
 * sign-in link that never left, a lock lost mid-run or one whose release or
 * session close failed. Added in 0.17.0.
 */
export const ERROR_EVENTS: ReadonlySet<string> = readOnly(
  new Set([
    "serve.request_failed",
    "serve.uncaught",
    "serve.auth_threw",
    "serve.tool_threw",
    "serve.request_threw",
    "serve.instructions_failed",
    "usage.sink_failed",
    "usage.call_log_failed",
    "usage.call_log_dropped",
    "usage.call_log_prune_failed",
    "usage.spend_record_failed",
    "usage.spend_write_failed",
    "auth.magic_link_send_failed",
    "drain.release_failed",
    "drain.settle_failed",
    "runs.record_failed",
    "lock.session_lost",
    "lock.recovery_exhausted",
    "lock.unlock_failed",
    "lock.end_failed",
  ]),
);

/**
 * `set` frozen with add, delete and clear refused, against one sink
 * changing another's view by accident. Not a security boundary: code in the
 * same process can still reach `Set.prototype` and read or alter the set.
 */
function readOnly(set: Set<string>): ReadonlySet<string> {
  const refuse = () => {
    throw new TypeError("rootstock serve: ERROR_EVENTS is read-only");
  };
  return Object.freeze(Object.assign(set, { add: refuse, delete: refuse, clear: refuse }));
}

/**
 * Degraded but nothing lost: a probe or resolver failing, a limit hit, a
 * fallback taken, a drain stopping early or a lock recovery under way (its
 * work is retried or reclaimed). Exported for this module's test only
 * (index.ts and the `severity` subpath do not).
 */
export const WARN_EVENTS: ReadonlySet<string> = new Set([
  "serve.probe_failed",
  "serve.probe_timeout",
  "serve.probe_skipped",
  "serve.scope_resolve_failed",
  "serve.unauthenticated_http",
  "serve.seam_runtime_rebuilt",
  "serve.host_refused",
  "serve.delegated_header_ignored",
  "serve.rate_limited",
  "serve.turn_budget_exhausted",
  "serve.resource_unscoped",
  "serve.method_refused",
  "serve.skill_warning",
  "serve.sdk_warning",
  "auth.rate_limited",
  "usage.price_failed",
  "usage.spend_bad_usage",
  "usage.spend_unpriced",
  "usage.spend_refused",
  "usage.call_log_prune_clock_failed",
  "serve.jwks_read_abandoned",
  "drain.sources_stopped",
  "drain.failed",
  "drain.aborted",
  "drain.queue_jammed",
  "drain.all_failed",
  "runner.batch_rolled_back",
  "runner.repoint_failed",
  "runner.resolve_failed",
  "runner.settle_refused",
  "runs.after_run_failed",
  "runs.identity_failed",
  "lock.keepalive_failed",
  "lock.fence_missing",
  "lock.probe_stalled",
  "lock.recovery_failed",
  "lock.terminate_failed",
  "queue.lost",
]);

/**
 * The severity of a rootstock event by its rootstock name: "error" for
 * `ERROR_EVENTS`, "warn" for a degraded path that lost nothing, "info" for
 * everything else (an unknown name included). A serve event renamed through
 * `profile.logNames` is not recognized by its new name: map it back first.
 * Added in 0.17.0.
 */
export function eventSeverity(event: string): "error" | "warn" | "info" {
  if (ERROR_EVENTS.has(event)) return "error";
  if (WARN_EVENTS.has(event)) return "warn";
  return "info";
}
