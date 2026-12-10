import { describe, expect, test } from "bun:test";
import {
  isModelRateLimit,
  MODEL_RATE_LIMIT_WAIT_MS,
  type ModelClient,
  pacedModelClient,
} from "./index.ts";

const httpError = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`model read failed with ${status}`), {
    status,
    response: { status, headers: new Headers(headers) },
  });

const opts = { url: "https://m.test/x", method: "POST" as const, timeout: 1, data: {} };

/** A client that throws each queued error in turn, then answers `{ n }`. */
function scripted(errors: unknown[]) {
  let calls = 0;
  const client: ModelClient = {
    async request<T>() {
      calls += 1;
      const err = errors.shift();
      if (err !== undefined) throw err;
      return { data: { n: calls } as T };
    },
  };
  return { client, calls: () => calls };
}

function harness(errors: unknown[]) {
  const s = scripted(errors);
  const sleeps: number[] = [];
  let takes = 0;
  const events: string[] = [];
  const paced = pacedModelClient(s.client, {
    limiter: {
      take: async () => {
        takes += 1;
      },
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onRateLimit: ({ url, waitMs, waits }) => events.push(`rate ${url} ${waitMs} ${waits}`),
    onTransient: ({ status, attempt }) => events.push(`transient ${status} ${attempt}`),
  });
  return { paced, sleeps, takes: () => takes, calls: s.calls, events };
}

describe("isModelRateLimit", () => {
  test("a 429 status, or a quota message with no status", () => {
    expect(isModelRateLimit(httpError(429))).toBe(true);
    expect(isModelRateLimit(new Error("8: RESOURCE_EXHAUSTED quota"))).toBe(true);
    expect(isModelRateLimit(new Error("upstream said Too Many Requests"))).toBe(true);
    expect(isModelRateLimit(httpError(500))).toBe(false);
    expect(isModelRateLimit("nope")).toBe(false);
  });
});

describe("pacedModelClient", () => {
  test("a throttle waits the default and does not spend an attempt", async () => {
    const h = harness([httpError(429), httpError(429), httpError(429), httpError(429)]);
    const res = await h.paced.request<{ n: number }>(opts);
    expect(res.data.n).toBe(5);
    expect(h.sleeps).toEqual(Array(4).fill(MODEL_RATE_LIMIT_WAIT_MS));
    expect(h.takes()).toBe(5);
    expect(h.events[0]).toBe(`rate https://m.test/x ${MODEL_RATE_LIMIT_WAIT_MS} 1`);
  });

  test("Retry-After seconds win, capped at a minute", async () => {
    const h = harness([
      httpError(429, { "retry-after": "3" }),
      httpError(429, { "retry-after": "999" }),
    ]);
    await h.paced.request(opts);
    expect(h.sleeps).toEqual([3000, 60_000]);
  });

  test("5xx and status-less failures back off and retry", async () => {
    const h = harness([httpError(503), new Error("socket hang up")]);
    const res = await h.paced.request<{ n: number }>(opts);
    expect(res.data.n).toBe(3);
    expect(h.sleeps).toEqual([2000, 4000]);
    expect(h.events).toEqual(["transient 503 1", "transient null 2"]);
  });

  test("a refusal or a missing model is rethrown on the first try", async () => {
    for (const status of [400, 403, 404]) {
      const h = harness([httpError(status)]);
      await expect(h.paced.request(opts)).rejects.toThrow(`failed with ${status}`);
      expect(h.calls()).toBe(1);
      expect(h.sleeps).toEqual([]);
    }
  });

  test("running out of throttle waits throws instead of hammering", async () => {
    const h = harness(Array(20).fill(httpError(429)));
    await expect(h.paced.request(opts)).rejects.toThrow("rate-limited 9 times");
    expect(h.calls()).toBe(9);
  });

  test("the last transient failure is rethrown", async () => {
    const h = harness([httpError(500), httpError(502), httpError(503)]);
    await expect(h.paced.request(opts)).rejects.toThrow("failed with 503");
    expect(h.calls()).toBe(3);
  });

  test("hooks are optional", async () => {
    const s = scripted([httpError(429), httpError(500)]);
    const paced = pacedModelClient(s.client, {
      limiter: { take: async () => {} },
      sleep: async () => {},
      rateLimitWaitMs: 1,
      backoffMs: () => 1,
      budgets: { maxAttempts: 2, maxRateLimitWaits: 1 },
    });
    expect((await paced.request<{ n: number }>(opts)).data.n).toBe(3);
  });
});
