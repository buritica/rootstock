import { describe, expect, test } from "bun:test";
import { classifyFailure, httpStatusOf } from "./call.ts";
import {
  choice,
  isInvalidResponseDataError,
  isStatusRetryable,
  JEV_MAX_CHOICE_OPTIONS,
  JevError,
  type JevEvaluateArgs,
  jevClient,
  normalizeAnswer,
  noul,
  readMarketCost,
  recoverPartialResponse,
  score,
  toSdkQuestions,
  validateJevRequest,
} from "./jev.ts";

/** A stand-in for the SDK's InvalidResponseDataError: same marker, same fields. */
function invalidResponseData(message: string, data: unknown): Error {
  const err = new Error(message) as Error & { data: unknown };
  (err as unknown as Record<symbol, unknown>)[
    Symbol.for("vercel.ai.error.AI_InvalidResponseDataError")
  ] = true;
  err.data = data;
  return err;
}

function apiCallError(statusCode: number): Error {
  return Object.assign(new Error(`status ${statusCode}`), { statusCode });
}

const options = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`o${i}`, "x"]));

describe("validateJevRequest", () => {
  test("refuses no questions, too few or too many options and levels", () => {
    expect(() => validateJevRequest({}, {})).toThrow(JevError);
    expect(() => validateJevRequest({}, { q: choice("i", options(1)) })).toThrow(
      'choice question "q" needs at least 2 options, got 1',
    );
    expect(() =>
      validateJevRequest({}, { q: choice("i", options(JEV_MAX_CHOICE_OPTIONS + 1)) }),
    ).toThrow("over Jev's 255 cap");
    expect(() => validateJevRequest({}, { q: score("i", ["a"]) })).toThrow(
      "needs at least 2 ordered levels, got 1",
    );
    expect(() =>
      validateJevRequest({}, { q: score("i", Array(JEV_MAX_CHOICE_OPTIONS + 1).fill("l")) }),
    ).toThrow("levels, over Jev's 255 cap");
    expect(validateJevRequest({}, { q: choice("i", options(JEV_MAX_CHOICE_OPTIONS)) })).toBe("{}");
  });

  test("serializes the state and enforces the budget only when one is given", () => {
    expect(validateJevRequest("raw", { q: noul("i") })).toBe("raw");
    expect(validateJevRequest(undefined, { q: noul("i") })).toBe("null");
    expect(validateJevRequest("x".repeat(50), { q: noul("i") })).toHaveLength(50);
    expect(() => validateJevRequest("x".repeat(11), { q: noul("i") }, 10)).toThrow(
      "state is 11 chars, over the 10-char budget",
    );
    expect(validateJevRequest("x".repeat(10), { q: noul("i") }, 10)).toHaveLength(10);
  });
});

test("toSdkQuestions maps noul to boolean and levels to criteria, keeping key order", () => {
  const sdk = toSdkQuestions({
    c: choice("pick", { a: "A", b: { what: "B", not_for: "A" } }),
    s: score("rate", ["low", "high"]),
    n: noul("yes?"),
    m: noul("sure?", { true: "T", false: "F" }),
  });
  expect(JSON.stringify(sdk)).toBe(
    JSON.stringify({
      c: {
        type: "choice",
        instructions: "pick",
        criteria: { a: "A", b: { what: "B", not_for: "A" } },
      },
      s: { type: "score", instructions: "rate", criteria: ["low", "high"] },
      n: { type: "boolean", instructions: "yes?" },
      m: { type: "boolean", instructions: "sure?", criteria: { true: "T", false: "F" } },
    }),
  );
});

describe("normalizeAnswer", () => {
  const meta = { typesafe: { confidence: { q: 0.8, bad: "x" } } };

  test("choice keeps finite probabilities for its own options and refuses a foreign pick", () => {
    const q = choice("i", { a: "A", b: "B" });
    expect(
      normalizeAnswer("q", q, { choice: "a", probabilities: { a: 0.7, b: "x", z: 1 } }, meta),
    ).toEqual({
      type: "choice",
      choice: "a",
      probabilities: { a: 0.7 },
      confidence: 0.8,
    });
    expect(normalizeAnswer("q", q, { choice: "z" }, meta)).toEqual({
      type: "error",
      error: 'question "q": choice "z" is not one of the given options',
    });
    // An inherited key is not an option.
    expect(normalizeAnswer("q", q, { choice: "toString" }, meta).type).toBe("error");
  });

  test("score clamps the level, fills missing levels with 0 and refuses a non-number", () => {
    const q = score("i", ["low", "mid", "high"]);
    expect(
      normalizeAnswer("q", q, { score: 2.4, probabilities: { "0": 0.1, "2": 0.9 } }, undefined),
    ).toEqual({
      type: "score",
      score: 2.4,
      level: 2,
      levelLabel: "high",
      probabilities: [0.1, 0, 0.9],
      confidence: null,
    });
    expect(normalizeAnswer("q", q, { score: -3 }, undefined)).toMatchObject({
      level: 0,
      levelLabel: "low",
    });
    expect(normalizeAnswer("q", q, { score: "1" }, undefined).type).toBe("error");
  });

  test("noul returns the probability, and a missing answer is an error", () => {
    expect(normalizeAnswer("bad", noul("i"), { probability: 0.25 }, meta)).toEqual({
      type: "noul",
      probability: 0.25,
      confidence: null,
    });
    expect(normalizeAnswer("q", noul("i"), { probability: Number.NaN }, meta).type).toBe("error");
    expect(normalizeAnswer("q", noul("i"), undefined, meta)).toEqual({
      type: "error",
      error: 'no answer for question "q"',
    });
  });
});

test("readMarketCost parses strings and numbers and never reads absent as 0", () => {
  expect(readMarketCost({ gateway: { marketCost: "0.000015" } })).toBe(0.000015);
  expect(readMarketCost({ gateway: { marketCost: 0.5 } })).toBe(0.5);
  expect(readMarketCost({ gateway: { marketCost: " " } })).toBeNull();
  expect(readMarketCost({ gateway: { marketCost: "abc" } })).toBeNull();
  expect(readMarketCost(undefined)).toBeNull();
});

test("recoverPartialResponse takes a validation error that names one of our questions", () => {
  const sdk = { a: {}, b: {} };
  const named = invalidResponseData('Question "a" did not select a highest-probability option.', {
    a: { choice: "x" },
    b: { probability: 0.4 },
  });
  expect(isInvalidResponseDataError(named)).toBe(true);
  expect(recoverPartialResponse(named, sdk)).toEqual({
    answers: { a: { choice: "x" }, b: { probability: 0.4 } },
    providerMetadata: undefined,
    usage: undefined,
    sdkAnswerErrors: { a: 'Question "a" did not select a highest-probability option.' },
  });
  expect(
    recoverPartialResponse(invalidResponseData("Evaluation must return …", {}), sdk),
  ).toBeNull();
  expect(recoverPartialResponse(invalidResponseData('Question "zz" bad', {}), sdk)).toBeNull();
  expect(recoverPartialResponse(invalidResponseData('Question "a" bad', null), sdk)).toBeNull();
  expect(recoverPartialResponse(new Error('Question "a" bad'), sdk)).toBeNull();
});

test("classifyFailure reads Retry-After from the AI SDK's responseHeaders", () => {
  const err = Object.assign(new Error("rate limited"), {
    statusCode: 429,
    responseHeaders: { "retry-after": "7" },
  });
  expect(classifyFailure(err)).toEqual({ kind: "status", status: 429, retryAfterMs: 7000 });
});

test("httpStatusOf reads the AI SDK's statusCode", () => {
  expect(httpStatusOf(apiCallError(503))).toBe(503);
  expect(isStatusRetryable({ kind: "status", status: 429, retryAfterMs: undefined })).toBe(true);
  expect(isStatusRetryable({ kind: "status", status: 404, retryAfterMs: undefined })).toBe(false);
  expect(isStatusRetryable({ kind: "other" })).toBe(false);
});

describe("jevClient", () => {
  const ok = {
    answers: { q: { probability: 0.9 } },
    providerMetadata: { typesafe: { model: "jev-1.2.3" }, gateway: { marketCost: "0.01" } },
    usage: { inputTokens: 10, outputTokens: 2 },
    response: { modelId: "requested/slug" },
  };

  test("own retry: retries a 5xx, tells the SDK maxRetries 0, resolves the model per attempt", async () => {
    const calls: JevEvaluateArgs[] = [];
    const slugs: string[] = [];
    const sleeps: number[] = [];
    let n = 0;
    const client = jevClient({
      model: "vendor/jev",
      resolveModel: (slug) => {
        slugs.push(slug);
        return { built: slug };
      },
      evaluate: async (args) => {
        calls.push(args);
        if (n++ === 0) throw apiCallError(502);
        return ok;
      },
      retry: { maxRetries: 1, backoffMs: (k) => 100 * k, retryable: isStatusRetryable },
      timeoutMs: 1000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const result = await client.evaluate({ s: 1 }, { q: noul("yes?") });
    expect(result.answers.q).toEqual({ type: "noul", probability: 0.9, confidence: null });
    expect(result.model).toBe("jev-1.2.3");
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 2, marketCostUsd: 0.01 });
    expect(sleeps).toEqual([100]);
    expect(slugs).toEqual(["vendor/jev", "vendor/jev"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.maxRetries).toBe(0);
    expect(calls[0]?.model).toEqual({ built: "vendor/jev" });
    expect(calls[0]?.state).toEqual({ s: 1 });
    expect(calls[0]?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.abortSignal).not.toBe(calls[1]?.abortSignal);
    expect("providerOptions" in (calls[0] ?? {})).toBe(false);
  });

  test("own retry: gives up on a 4xx and on a refusal from resolveModel, rethrowing the error", async () => {
    const e400 = apiCallError(400);
    let tries = 0;
    const client = jevClient({
      model: "m",
      evaluate: async () => {
        tries++;
        throw e400;
      },
      retry: { maxRetries: 3, backoffMs: () => 0, retryable: isStatusRetryable },
    });
    await expect(client.evaluate({}, { q: noul("i") })).rejects.toBe(e400);
    expect(tries).toBe(1);

    const refused = new JevError("not configured");
    let resolves = 0;
    const noKey = jevClient({
      model: "m",
      resolveModel: () => {
        resolves++;
        throw refused;
      },
      evaluate: async () => ok,
      retry: { maxRetries: 3, backoffMs: () => 0, retryable: () => true },
      sleep: async () => {},
    });
    // Retryable says yes, so the refusal is tried maxRetries+1 times and the same error comes back.
    await expect(noKey.evaluate({}, { q: noul("i") })).rejects.toBe(refused);
    expect(resolves).toBe(4);
  });

  test("SDK retry: hands maxRetries through only when given, and sends providerOptions when set", async () => {
    const calls: JevEvaluateArgs[] = [];
    const client = jevClient({
      model: "vendor/jev",
      evaluate: async (args) => {
        calls.push(args);
        return ok;
      },
      providerOptions: { gateway: { zdr: true } },
    });
    await client.evaluate({}, { q: noul("i") });
    await client.evaluate({}, { q: noul("i") }, { maxRetries: 0, model: "other/jev" });
    expect(calls[0]).toEqual({
      model: "vendor/jev",
      state: {},
      questions: { q: { type: "boolean", instructions: "i" } },
      providerOptions: { gateway: { zdr: true } },
    });
    expect("abortSignal" in (calls[0] ?? {})).toBe(false);
    expect(calls[1]?.maxRetries).toBe(0);
    expect(calls[1]?.model).toBe("other/jev");
  });

  test("a call's abortSignal replaces the client timeout", async () => {
    const signal = new AbortController().signal;
    let seen: AbortSignal | undefined;
    const client = jevClient({
      model: "m",
      timeoutMs: 5,
      evaluate: async (args) => {
        seen = args.abortSignal;
        return ok;
      },
    });
    await client.evaluate({}, { q: noul("i") }, { abortSignal: signal });
    expect(seen).toBe(signal);
  });

  test("one invalid answer costs that question, and the rest stand", async () => {
    const client = jevClient({
      model: "m",
      evaluate: async () => {
        throw invalidResponseData('Question "a" did not select a highest-probability option.', {
          a: { choice: "x", probabilities: { x: 0.1, y: 0.2 } },
          b: { probability: 0.3 },
        });
      },
    });
    const r = await client.evaluate({}, { a: choice("i", { x: "X", y: "Y" }), b: noul("i") });
    expect(r.answers.a).toEqual({
      type: "error",
      error: 'Question "a" did not select a highest-probability option.',
    });
    expect(r.answers.b).toEqual({ type: "noul", probability: 0.3, confidence: null });
    expect(r.model).toBeNull();
    expect(r.usage).toMatchObject({ inputTokens: 0, outputTokens: 0, marketCostUsd: null });
  });

  test("around sees the canonical request, onUsage fires once, and the served model falls back", async () => {
    const seen: unknown[] = [];
    const usages: unknown[] = [];
    let t = 0;
    const client = jevClient({
      model: "vendor/jev",
      evaluate: async () => ({ ...ok, providerMetadata: undefined }),
      around: async (request, call) => {
        seen.push(request);
        return call();
      },
      onUsage: (u) => usages.push(u),
      now: () => (t += 5),
    });
    const r = await client.evaluate({ b: 1 }, { q: score("i", ["lo", "hi"]) }, { purpose: "rank" });
    expect(seen).toEqual([
      {
        model: "vendor/jev",
        state: '{"b":1}',
        questions: { q: { type: "score", instructions: "i", criteria: ["lo", "hi"] } },
      },
    ]);
    expect(r.model).toBe("requested/slug");
    expect(usages).toEqual([
      {
        latencyMs: expect.any(Number),
        inputTokens: 10,
        outputTokens: 2,
        marketCostUsd: null,
        purpose: "rank",
        model: "vendor/jev",
      },
    ]);
    expect(r.usage.latencyMs).toBeGreaterThan(0);
    expect(r.answers.q.type).toBe("error");
  });

  test("the served model is null when neither the provider nor the SDK names one", async () => {
    const client = jevClient({
      model: "m",
      evaluate: async () => ({ answers: { q: { probability: 0.5 } }, response: { modelId: 42 } }),
    });
    const r = await client.evaluate({}, { q: noul("i") });
    expect(r.model).toBeNull();
    expect(r.answers.q).toEqual({ type: "noul", probability: 0.5, confidence: null });
  });

  test("a refused request never reaches the SDK", async () => {
    let called = false;
    const client = jevClient({
      model: "m",
      maxStateChars: 3,
      evaluate: async () => {
        called = true;
        return ok;
      },
    });
    await expect(client.evaluate("long", { q: noul("i") })).rejects.toThrow(JevError);
    expect(called).toBe(false);
  });
});
