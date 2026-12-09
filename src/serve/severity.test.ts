import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import * as serve from "./index.ts";
import { ERROR_EVENTS, eventSeverity, WARN_EVENTS } from "./severity.ts";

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

  test("a held or lost lock and a lost run record are errors; a stopped drain warns", () => {
    for (const event of [
      "drain.release_failed",
      "drain.settle_failed",
      "runs.record_failed",
      "lock.session_lost",
      "lock.unlock_failed",
    ]) {
      expect(eventSeverity(event)).toBe("error");
    }
    expect(eventSeverity("drain.sources_stopped")).toBe("warn");
    expect(eventSeverity("serve.jwks_read_abandoned")).toBe("warn");
    expect(eventSeverity("lock.recovered")).toBe("info");
    expect(eventSeverity("drain.done")).toBe("info");
  });

  test("a limit hit is a warning", () => {
    expect(eventSeverity("usage.spend_refused")).toBe("warn");
    expect(eventSeverity("serve.rate_limited")).toBe("warn");
  });

  test("every error and warn name is one rootstock writes", async () => {
    // A misspelt or renamed event would sit in a set no line ever matches.
    let source = "";
    for (const dir of [
      "src/serve",
      "src/usage",
      "src/runner",
      "src/runs",
      "src/lock",
      "src/queue",
    ]) {
      const root = new URL(`../../${dir}/`, import.meta.url);
      for (const name of await readdir(root, { recursive: true })) {
        if (!name.endsWith(".ts") || /\.(test|test-support|pg)\.ts$/.test(name)) continue;
        if (name === "severity.ts") continue;
        source += await Bun.file(new URL(name, root)).text();
      }
    }
    const unwritten = [...ERROR_EVENTS, ...WARN_EVENTS].filter((e) => !source.includes(`"${e}"`));
    expect(unwritten).toEqual([]);
  });

  test("ERROR_EVENTS is frozen against accidental change", () => {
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
