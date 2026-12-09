import { describe, expect, test } from "bun:test";
import * as serve from "./index.ts";
import { ERROR_EVENTS, eventSeverity } from "./severity.ts";

describe("eventSeverity", () => {
  test("the call-log failures and lost answers are errors", () => {
    for (const event of [
      "usage.call_log_failed",
      "usage.call_log_dropped",
      "usage.call_log_prune_failed",
      "serve.request_failed",
      "serve.uncaught",
    ]) {
      expect(ERROR_EVENTS.has(event)).toBe(true);
      expect(eventSeverity(event)).toBe("error");
    }
  });

  test("a degraded path is a warning; recoveries, requests and unknown names are info", () => {
    expect(eventSeverity("serve.probe_failed")).toBe("warn");
    expect(eventSeverity("serve.scope_resolve_failed")).toBe("warn");
    expect(eventSeverity("usage.call_log_recovered")).toBe("info");
    expect(eventSeverity("serve.request")).toBe("info");
    expect(eventSeverity("app.request")).toBe("info");
  });

  test("ERROR_EVENTS cannot be changed by a consumer", () => {
    expect(Object.isFrozen(ERROR_EVENTS)).toBe(true);
    expect(() => (ERROR_EVENTS as Set<string>).add("x")).toThrow();
  });

  test("serve and usage export the same values", async () => {
    const usage = await import("../usage/index.ts");
    expect(serve.eventSeverity).toBe(eventSeverity);
    expect(serve.ERROR_EVENTS).toBe(ERROR_EVENTS);
    expect(usage.eventSeverity).toBe(eventSeverity);
    expect(usage.ERROR_EVENTS).toBe(ERROR_EVENTS);
  });
});
