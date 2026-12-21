import { describe, expect, test } from "bun:test";
import { classifyFailure, httpStatusOf, type RetryPolicy, runAttempts } from "./call.ts";
import { embedBody, geminiClient, generateBody, type LlmUsage, readTokenCounts } from "./client.ts";
import {
  LlmConfigError,
  LlmDeadlineError,
  LlmHttpError,
  LlmResponseError,
  LlmTransportError,
} from "./errors.ts";
import {
  apiKeyTransport,
  clientTransport,
  parseRetryAfter,
  scrubSecrets,
  type VertexRequestClient,
  vertexHost,
  vertexTransport,
} from "./transport.ts";

const KEY = "test-key-123";

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(
  answers: ((i: number) => Response | Promise<Response>)[] | ((i: number) => Response),
) {
  const seen: Seen[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(String(input), init);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k] = v;
    });
    seen.push({ url: req.url, headers, body: JSON.parse(await req.text()) });
    const i = seen.length - 1;
    if (typeof answers === "function") return answers(i);
    const answer = answers[i];
    if (!answer) throw new Error(`no answer for request ${i}`);
    return answer(i);
  };
  return { fetch: fn as typeof fetch, seen };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const generated = (text: string, usage?: Record<string, number>) =>
  json({
    candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
    ...(usage ? { usageMetadata: usage } : {}),
  });

const never: RetryPolicy = { maxRetries: 0, backoffMs: () => 0, retryable: () => false };
const transient: RetryPolicy = {
  maxRetries: 3,
  backoffMs: (n) => 100 * n,
  retryable: (f) =>
    (f.kind === "status" && (f.status === 429 || f.status >= 500)) || f.kind === "transport",
};

function clientWith(
  fetchFn: typeof fetch,
  policy: RetryPolicy = never,
  extra: { onUsage?: (u: LlmUsage) => void; sleeps?: number[] } = {},
) {
  return geminiClient({
    transport: apiKeyTransport({ apiKey: KEY, fetch: fetchFn }),
    retry: policy,
    timeoutMs: { generate: 1000, embed: 500 },
    onUsage: extra.onUsage,
    sleep: async (ms) => {
      extra.sleeps?.push(ms);
    },
  });
}

describe("request bodies", () => {
  test("a prompt string becomes one text part; config and system instruction pass through", () => {
    expect(
      generateBody({
        model: "m",
        contents: "hola",
        systemInstruction: "be brief",
        generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
      }),
    ).toEqual({
      contents: [{ parts: [{ text: "hola" }] }],
      generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
      systemInstruction: { parts: [{ text: "be brief" }] },
    });
  });

  test("raw contents pass through untouched, and absent fields are omitted", () => {
    const contents = [{ role: "user", parts: [{ inlineData: { mimeType: "x", data: "AA" } }] }];
    expect(generateBody({ model: "m", contents })).toEqual({ contents });
  });

  test("embed body carries only the fields asked for", () => {
    expect(embedBody({ model: "e", text: "t" })).toEqual({ content: { parts: [{ text: "t" }] } });
    expect(
      embedBody({
        model: "e",
        text: "t",
        modelField: true,
        taskType: "RETRIEVAL_QUERY",
        outputDimensionality: 8,
      }),
    ).toEqual({
      model: "models/e",
      content: { parts: [{ text: "t" }] },
      taskType: "RETRIEVAL_QUERY",
      outputDimensionality: 8,
    });
  });
});

describe("apiKeyTransport", () => {
  test("the key rides the header, never the URL", async () => {
    const { fetch, seen } = fakeFetch([() => generated("ok")]);
    await clientWith(fetch).generate({ model: "m-1", contents: "x" });
    expect(seen[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/m-1:generateContent",
    );
    expect(seen[0]?.url).not.toContain(KEY);
    expect(seen[0]?.headers["x-goog-api-key"]).toBe(KEY);
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
  });

  test("a key a header cannot carry is refused without repeating it", async () => {
    const { fetch, seen } = fakeFetch([() => generated("ok")]);
    const t = apiKeyTransport({ apiKey: "bad keyé", fetch });
    const err = await t
      .send({ model: "m", method: "generateContent", body: {}, timeoutMs: 10 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmConfigError);
    expect(String((err as Error).message)).not.toContain("bad key");
    expect(seen).toHaveLength(0);
  });

  test("a non-2xx answer is an LlmHttpError with the scrubbed body and Retry-After", async () => {
    const { fetch } = fakeFetch([
      () => new Response(`echo:${KEY}:back`, { status: 429, headers: { "retry-after": "2" } }),
    ]);
    const t = apiKeyTransport({ apiKey: ` ${KEY} `, fetch, redaction: "***" });
    const err = (await t
      .send({ model: "m", method: "embedContent", body: {}, timeoutMs: 10 })
      .catch((e: unknown) => e)) as LlmHttpError;
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err.status).toBe(429);
    expect(err.body).toBe("echo:***:back");
    expect(err.retryAfterMs).toBe(2000);
  });

  test("a transport failure keeps name and code, drops the cause, scrubs the message", async () => {
    const boom = Object.assign(new Error(`connect failed for ${KEY}`), {
      code: "ECONNRESET",
      path: `https://x/?key=${KEY}`,
    });
    const t = apiKeyTransport({
      apiKey: KEY,
      fetch: (async () => {
        throw boom;
      }) as unknown as typeof fetch,
    });
    const err = (await t
      .send({ model: "m", method: "generateContent", body: {}, timeoutMs: 10 })
      .catch((e: unknown) => e)) as LlmTransportError;
    expect(err).toBeInstanceOf(LlmTransportError);
    expect(err.code).toBe("ECONNRESET");
    expect(err.timeout).toBe(false);
    expect(err.message).not.toContain(KEY);
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain(KEY);
  });

  test("a body that is not JSON is an unreadable LlmResponseError", async () => {
    const { fetch } = fakeFetch([() => new Response("<html>", { status: 200 })]);
    const err = (await apiKeyTransport({ apiKey: KEY, fetch })
      .send({ model: "m", method: "generateContent", body: {}, timeoutMs: 10 })
      .catch((e: unknown) => e)) as LlmResponseError;
    expect(err).toBeInstanceOf(LlmResponseError);
    expect(err.reason).toBe("unreadable");
  });

  test("a body that fails mid-read is unreadable, scrubbed; an aborted read is a transport timeout", async () => {
    const failing = (name: string) =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          const e = new Error(`read broke near ${KEY}`);
          e.name = name;
          throw e;
        },
      }) as unknown as Response;
    const send = (name: string) =>
      apiKeyTransport({
        apiKey: KEY,
        fetch: (async () => failing(name)) as unknown as typeof fetch,
      })
        .send({ model: "m", method: "generateContent", body: {}, timeoutMs: 1000 })
        .catch((e: unknown) => e);

    const broken = (await send("Error")) as LlmResponseError;
    expect(broken).toBeInstanceOf(LlmResponseError);
    expect(broken.reason).toBe("unreadable");
    expect(broken.message).not.toContain(KEY);

    const aborted = (await send("TimeoutError")) as LlmTransportError;
    expect(aborted).toBeInstanceOf(LlmTransportError);
    expect(aborted.timeout).toBe(true);
    expect(aborted.message).not.toContain(KEY);
  });

  test("a refusal whose body is empty has no bodyError", async () => {
    const { fetch } = fakeFetch([() => new Response(null, { status: 503 })]);
    await expect(
      apiKeyTransport({ apiKey: KEY, fetch }).send({
        model: "m",
        method: "embedContent",
        body: {},
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ status: 503, body: "", bodyError: undefined });
  });

  test("a refusal whose body breaks or stalls keeps its status, and says why the body is empty", async () => {
    const refusal = (status: number, error: Error) =>
      new Response(new ReadableStream({ start: (c) => c.error(error) }), {
        status,
        headers: { "retry-after": "3" },
      });
    const { fetch } = fakeFetch([
      () => refusal(429, new Error(`read broke near ${KEY}`)),
      () => refusal(403, new DOMException("timed out", "TimeoutError")),
    ]);
    const transport = apiKeyTransport({ apiKey: KEY, fetch });
    const send = () =>
      transport.send({ model: "m", method: "embedContent", body: {}, timeoutMs: 1000 });

    // A 429 stays a status, so a retry policy still sees it.
    const kept = { name: "LlmHttpError", body: "", retryAfterMs: 3000 };
    await expect(send()).rejects.toMatchObject({
      ...kept,
      status: 429,
      bodyError: "Error: read broke near <redacted>",
    });
    // A 403 whose body stalls is a 403, never a timeout to retry.
    await expect(send()).rejects.toMatchObject({
      ...kept,
      status: 403,
      bodyError: "TimeoutError: timed out",
    });
  });
});

describe("vertexTransport", () => {
  test("posts through the injected client to the global host, errors untouched", async () => {
    const calls: { url: string; timeout: number; data: unknown }[] = [];
    const client: VertexRequestClient = {
      async request<T>(opts: { url: string; timeout: number; data: unknown }) {
        calls.push({ url: opts.url, timeout: opts.timeout, data: opts.data });
        return { data: { embedding: { values: [1, 2] }, truncated: true } as T };
      },
    };
    const c = geminiClient({
      transport: vertexTransport({ project: "p-1", client: async () => client }),
      retry: never,
      timeoutMs: 30,
    });
    const r = await c.embed({ model: "e-2", text: "t" });
    expect(r.values).toEqual([1, 2]);
    expect(r.truncated).toBe(true);
    expect(calls[0]?.url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p-1/locations/global/publishers/google/models/e-2:embedContent",
    );
    expect(calls[0]?.timeout).toBe(30);

    const gaxios = Object.assign(new Error("bad"), { response: { status: 400, data: {} } });
    const failing = geminiClient({
      transport: vertexTransport({
        project: "p",
        client: {
          request: async () => {
            throw gaxios;
          },
        },
      }),
      retry: never,
      timeoutMs: 1,
    });
    expect(await failing.embed({ model: "e", text: "t" }).catch((e: unknown) => e)).toBe(gaxios);
  });

  test("clientTransport sends to the caller's URL and adds a signal only under a deadline", async () => {
    const opts: Record<string, unknown>[] = [];
    const t = clientTransport({
      url: (m, k) => `https://x.test/${m}:${k}`,
      client: {
        async request<T>(o: Record<string, unknown>) {
          opts.push(o);
          return { data: { embedding: { values: [1] } } as T };
        },
      } as VertexRequestClient,
    });
    expect(t.surface).toBe("vertex");
    const c = geminiClient({ transport: t, retry: never, timeoutMs: 7 });
    await c.embed({ model: "e", text: "t", taskType: "Q", outputDimensionality: 2 });
    expect(opts[0]).toEqual({
      url: "https://x.test/e:embedContent",
      method: "POST",
      timeout: 7,
      data: { content: { parts: [{ text: "t" }] }, taskType: "Q", outputDimensionality: 2 },
    });
    await c.embed({ model: "e", text: "t" }, { deadlineMs: 1000 });
    expect(opts[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("a regional location uses the regional host", () => {
    expect(vertexHost("us-central1")).toBe("https://us-central1-aiplatform.googleapis.com");
  });
});

describe("geminiClient", () => {
  test("generate returns text, finish reason and usage, and meters once", async () => {
    const usages: LlmUsage[] = [];
    const { fetch } = fakeFetch([
      () =>
        generated("hi", {
          promptTokenCount: 10,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 2,
          totalTokenCount: 15,
        }),
    ]);
    const r = await clientWith(fetch, never, { onUsage: (u) => usages.push(u) }).generate(
      { model: "m", contents: "x" },
      { purpose: "extract" },
    );
    expect(r.text).toBe("hi");
    expect(r.finishReason).toBe("STOP");
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      model: "m",
      method: "generateContent",
      purpose: "extract",
      inputTokens: 10,
      outputTokens: 5,
      reported: true,
      attempts: 1,
    });
  });

  test("a missing usage block meters zeros and says it was not reported", async () => {
    const usages: LlmUsage[] = [];
    const { fetch } = fakeFetch([() => json({ embedding: { values: [0.5] } })]);
    await clientWith(fetch, never, { onUsage: (u) => usages.push(u) }).embed({
      model: "e",
      text: "t",
    });
    expect(usages[0]).toMatchObject({ inputTokens: 0, outputTokens: 0, reported: false });
    expect(usages[0]?.counts.prompt).toBeUndefined();
  });

  test("a 429 then 200 retries with the policy's backoff and meters only the success", async () => {
    const usages: LlmUsage[] = [];
    const sleeps: number[] = [];
    const { fetch, seen } = fakeFetch([
      () => new Response("slow", { status: 429 }),
      () => new Response("down", { status: 503 }),
      () => generated("ok", { promptTokenCount: 1 }),
    ]);
    const r = await clientWith(fetch, transient, {
      onUsage: (u) => usages.push(u),
      sleeps,
    }).tryGenerate({ model: "m", contents: "x" });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(3);
    expect(sleeps).toEqual([100, 200]);
    expect(seen.map((s) => s.body)).toEqual([seen[0]?.body, seen[0]?.body, seen[0]?.body]);
    expect(usages).toHaveLength(1);
    expect(usages[0]?.attempts).toBe(3);
  });

  test("a non-retryable status fails at once; the error is thrown by generate", async () => {
    const { fetch, seen } = fakeFetch([() => new Response("bad", { status: 400 })]);
    const err = await clientWith(fetch, transient)
      .generate({ model: "m", contents: "x" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(seen).toHaveLength(1);
  });

  test("retries stop at maxRetries, and a per-call override wins", async () => {
    const down = () => new Response("down", { status: 500 });
    const a = fakeFetch(() => down());
    const r = await clientWith(a.fetch, transient).tryGenerate({ model: "m", contents: "x" });
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(4);
    const b = fakeFetch(() => down());
    const r0 = await clientWith(b.fetch, transient).tryGenerate(
      { model: "m", contents: "x" },
      { maxRetries: 0 },
    );
    expect(r0.attempts).toBe(1);
  });

  test("missing text fails the attempt (retryable if the policy says) unless requireText is false", async () => {
    const empty = () => json({ candidates: [] });
    const policy: RetryPolicy = {
      maxRetries: 1,
      backoffMs: () => 1,
      retryable: (f) => f.kind === "response" && f.reason === "missing",
    };
    const usages: LlmUsage[] = [];
    const a = fakeFetch(() => empty());
    const err = await clientWith(a.fetch, policy, { onUsage: (u) => usages.push(u) })
      .generate({ model: "m", contents: "x" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmResponseError);
    expect(a.seen).toHaveLength(2);
    expect(usages).toHaveLength(0);

    const b = fakeFetch(() => empty());
    const r = await clientWith(b.fetch, policy, { onUsage: (u) => usages.push(u) }).generate({
      model: "m",
      contents: "x",
      requireText: false,
    });
    expect(r.text).toBeUndefined();
    expect(usages).toHaveLength(1);
  });

  test("missing embedding values fail the attempt unless requireValues is false", async () => {
    const usages: LlmUsage[] = [];
    const a = fakeFetch(() => json({ embedding: {} }));
    const err = (await clientWith(a.fetch, never, { onUsage: (u) => usages.push(u) })
      .embed({ model: "e", text: "t" })
      .catch((e: unknown) => e)) as LlmResponseError;
    expect(err).toBeInstanceOf(LlmResponseError);
    expect(err.reason).toBe("missing");
    expect(usages).toHaveLength(0);

    const b = fakeFetch(() => json({ embedding: {} }));
    const r = await clientWith(b.fetch, never, { onUsage: (u) => usages.push(u) }).embed({
      model: "e",
      text: "t",
      requireValues: false,
    });
    expect(r.values).toBeUndefined();
    expect(usages).toHaveLength(1);
  });

  test("Retry-After is honored up to the cap, and above it the call fails now", async () => {
    const policy: RetryPolicy = { ...transient, retryAfterCapMs: 5000 };
    const sleeps: number[] = [];
    const a = fakeFetch([
      () => new Response("", { status: 429, headers: { "retry-after": "3" } }),
      () => generated("ok"),
    ]);
    await clientWith(a.fetch, policy, { sleeps }).generate({ model: "m", contents: "x" });
    expect(sleeps).toEqual([3000]);

    const b = fakeFetch([
      () => new Response("", { status: 429, headers: { "retry-after": "60" } }),
    ]);
    const r = await clientWith(b.fetch, policy).tryGenerate({ model: "m", contents: "x" });
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(1);
  });

  test("Retry-After is ignored without a cap", async () => {
    const sleeps: number[] = [];
    const a = fakeFetch([
      () => new Response("", { status: 429, headers: { "retry-after": "60" } }),
      () => generated("ok"),
    ]);
    await clientWith(a.fetch, transient, { sleeps }).generate({ model: "m", contents: "x" });
    expect(sleeps).toEqual([100]);
  });

  test("onRetry sees each wait with the model and method", async () => {
    const seenRetries: unknown[] = [];
    const { fetch } = fakeFetch([() => new Response("", { status: 503 }), () => generated("ok")]);
    await geminiClient({
      transport: apiKeyTransport({ apiKey: KEY, fetch }),
      retry: transient,
      timeoutMs: 10,
      sleep: async () => {},
      onRetry: (i) => seenRetries.push({ a: i.attempt, d: i.delayMs, m: i.model, k: i.method }),
    }).generate({ model: "m", contents: "x" });
    expect(seenRetries).toEqual([{ a: 1, d: 100, m: "m", k: "generateContent" }]);
  });

  test("a per-call onRetry replaces the client's", async () => {
    const clientLevel: number[] = [];
    const callLevel: number[] = [];
    const { fetch } = fakeFetch([() => new Response("", { status: 503 }), () => generated("ok")]);
    await geminiClient({
      transport: apiKeyTransport({ apiKey: KEY, fetch }),
      retry: transient,
      timeoutMs: 10,
      sleep: async () => {},
      onRetry: (i) => clientLevel.push(i.attempt),
    }).generate({ model: "m", contents: "x" }, { onRetry: (i) => callLevel.push(i.attempt) });
    expect(clientLevel).toEqual([]);
    expect(callLevel).toEqual([1]);
  });
});

describe("deadlines", () => {
  test("a deadline that fires mid-request aborts it as LlmDeadlineError", async () => {
    const hang = (async (_i: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      })) as unknown as typeof fetch;
    const err = await geminiClient({
      transport: apiKeyTransport({ apiKey: KEY, fetch: hang }),
      retry: transient,
      timeoutMs: 10_000,
    })
      .embed({ model: "e", text: "t" }, { deadlineMs: 20 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmDeadlineError);
    expect((err as LlmDeadlineError).deadlineMs).toBe(20);
  });

  test("a retry whose wait would cross the deadline is not attempted", async () => {
    let t = 0;
    const r = await runAttempts(
      {
        method: "embedContent",
        policy: { maxRetries: 3, backoffMs: () => 50, retryable: () => true },
        deadlineMs: 40,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      },
      async () => {
        throw new LlmHttpError("embedContent", 503, "", undefined);
      },
    );
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(1);
    if (!r.ok) expect(r.error).toBeInstanceOf(LlmHttpError);
  });
});

describe("guards", () => {
  test("a body that cannot serialize is thrown as-is, never sent, never a transport failure", async () => {
    const { fetch, seen } = fakeFetch([() => generated("ok")]);
    const err = await apiKeyTransport({ apiKey: KEY, fetch })
      .send({ model: "m", method: "generateContent", body: { n: 1n }, timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err).not.toBeInstanceOf(LlmTransportError);
    expect(classifyFailure(err)).toEqual({ kind: "other" });
    expect(seen).toHaveLength(0);
  });

  test("a NaN maxRetries stops after the first attempt instead of retrying forever", async () => {
    let calls = 0;
    const r = await runAttempts(
      {
        method: "generateContent",
        policy: { maxRetries: Number.NaN, backoffMs: () => 0, retryable: () => true },
        sleep: async () => {},
      },
      async () => {
        calls++;
        throw new LlmHttpError("generateContent", 503, "", undefined);
      },
    );
    expect(r.ok).toBe(false);
    expect(calls).toBe(1);
  });

  test("the per-attempt timeout fires on its own as a retryable transport timeout", async () => {
    const hang = (async (_i: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const r = await geminiClient({
      transport: apiKeyTransport({ apiKey: KEY, fetch: hang }),
      retry: { ...transient, maxRetries: 1 },
      timeoutMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }).tryGenerate({ model: "m", contents: "x" }, { deadlineMs: 5_000 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.attempts).toBe(2);
      expect(r.error).toBeInstanceOf(LlmTransportError);
      expect((r.error as LlmTransportError).timeout).toBe(true);
    }
    expect(sleeps).toEqual([100]);
  });
});

describe("classifyFailure", () => {
  test("reads gaxios-style statuses, timeouts and codes", () => {
    expect(classifyFailure({ response: { status: 503, headers: { "retry-after": "4" } } })).toEqual(
      {
        kind: "status",
        status: 503,
        retryAfterMs: 4000,
      },
    );
    expect(classifyFailure({ code: "429" })).toMatchObject({ kind: "status", status: 429 });
    expect(
      classifyFailure(Object.assign(new Error("t"), { name: "TimeoutError", code: 23 })),
    ).toEqual({
      kind: "transport",
      timeout: true,
    });
    expect(classifyFailure({ code: "ECONNABORTED" })).toEqual({ kind: "transport", timeout: true });
    expect(classifyFailure({ code: "ECONNRESET" })).toEqual({ kind: "transport", timeout: false });
    expect(classifyFailure(new Error("?"))).toEqual({ kind: "other" });
    expect(classifyFailure(new LlmDeadlineError("x", 1))).toEqual({ kind: "deadline" });
    expect(httpStatusOf({ code: 23 })).toBeUndefined();
  });
});

describe("helpers", () => {
  test("parseRetryAfter reads seconds and dates", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter(" 5 ")).toBe(5000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter(new Date(0).toUTCString(), 4_000)).toBe(0);
    expect(parseRetryAfter("soon")).toBeUndefined();
  });

  test("scrubSecrets removes a secret and its trimmed form", () => {
    expect(scrubSecrets("a:k:b", [" k "], "*")).toBe("a:*:b");
    expect(scrubSecrets("abc", [""], "*")).toBe("abc");
  });

  test("readTokenCounts accepts either key spelling", () => {
    expect(readTokenCounts({ usage_metadata: { prompt_token_count: 7 } })).toEqual({
      counts: { prompt: 7, candidates: undefined, thoughts: undefined, total: undefined },
      reported: true,
    });
    expect(readTokenCounts(null).reported).toBe(false);
  });
});
