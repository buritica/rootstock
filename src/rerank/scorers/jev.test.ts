import { describe, expect, test } from "bun:test";
import {
  type JevAnswer,
  type JevCallOptions,
  type JevClient,
  JevError,
  type JevQuestion,
  noul,
} from "../../llm/jev.ts";
import { fakeTime } from "../../serve/fakes.test-support.ts";
import { type RerankCandidate, rerank } from "../rerank.ts";
import { JEV_RELEVANCE_QUESTION, JevPairError, type JevScorerRetry, jevScorer } from "./jev.ts";

const cands = (...texts: string[]): RerankCandidate[] =>
  texts.map((text, i) => ({ id: `d${i}`, text }));

interface Call {
  state: { query: string; passage: string };
  questions: Record<string, JevQuestion>;
  options: JevCallOptions | undefined;
}

/** A Jev client stand-in: `answer(passage, attempt)` decides each answer or throws. */
function fakeJev(answer: (passage: string, attempt: number) => JevAnswer, calls: Call[] = []) {
  const attempts = new Map<string, number>();
  const client: JevClient = {
    async evaluate(state, questions, options) {
      const pair = state as Call["state"];
      calls.push({ state: pair, questions, options });
      const { passage } = pair;
      const attempt = (attempts.get(passage) ?? 0) + 1;
      attempts.set(passage, attempt);
      const a = answer(passage, attempt);
      return {
        answers: { relevant: a } as never,
        usage: { latencyMs: 1, inputTokens: 1, outputTokens: 0, marketCostUsd: null },
        model: "m",
      };
    },
  };
  return client;
}
const yes = (p: number): JevAnswer => ({ type: "noul", probability: p, confidence: null });

describe("jevScorer", () => {
  test("asks one relevance question per pair and scores by P(yes), in candidate order", async () => {
    const calls: Call[] = [];
    const jev = fakeJev((p) => yes(p === "relevant" ? 0.9 : 0.1), calls);
    const scores = await jevScorer({ jev })(
      "q",
      cands("other", "relevant"),
      new AbortController().signal,
    );
    expect(scores).toEqual([0.1, 0.9]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.state).toEqual({ query: "q", passage: "other" });
    expect(calls[0]?.questions).toEqual({ relevant: JEV_RELEVANCE_QUESTION });
    expect(calls[0]?.options).toMatchObject({ purpose: "rerank" });
  });

  test("passes the signal, model and purpose to the client", async () => {
    const calls: Call[] = [];
    const controller = new AbortController();
    await jevScorer({ jev: fakeJev(() => yes(1), calls), model: "small", purpose: "bench" })(
      "q",
      cands("a"),
      controller.signal,
    );
    expect(calls[0]?.options).toMatchObject({ purpose: "bench", model: "small" });
    const why = new Error("caller");
    controller.abort(why);
    expect(calls[0]?.options?.abortSignal?.reason).toBe(why);
  });

  test("asks the app's own question when given one", async () => {
    const calls: Call[] = [];
    const question = noul("Is it about invoices?");
    const scorer = jevScorer({ jev: fakeJev(() => yes(1), calls), question });
    await scorer("q", cands("a"), new AbortController().signal);
    expect(calls[0]?.questions).toEqual({ relevant: question });
  });

  test("refuses an answer of another type", async () => {
    const jev = fakeJev(() => ({ type: "score", score: 1 }) as JevAnswer);
    await expect(jevScorer({ jev })("q", cands("a"), new AbortController().signal)).rejects.toThrow(
      /of type score/,
    );
  });

  test("asks a failed pair once more: a thrown call or an error answer", async () => {
    const jev = fakeJev((p, attempt) => {
      if (attempt === 1 && p === "throws") throw new DOMException("late", "TimeoutError");
      if (attempt === 1 && p === "error") return { type: "error", error: "no answer" };
      return yes(0.5);
    });
    expect(
      await jevScorer({ jev })("q", cands("throws", "error", "ok"), new AbortController().signal),
    ).toEqual([0.5, 0.5, 0.5]);
  });

  test("a second failure fails the whole call", async () => {
    const jev = fakeJev(() => ({ type: "error", error: "no answer" }));
    await expect(jevScorer({ jev })("q", cands("a"), new AbortController().signal)).rejects.toThrow(
      /no answer/,
    );
  });

  test.each([
    ["a 401", Object.assign(new Error("key"), { statusCode: 401 }), 1],
    ["a 429", Object.assign(new Error("slow down"), { statusCode: 429 }), 1],
    ["a refused request", new JevError("state too long"), 1],
    [
      "the AI SDK's RetryError",
      Object.assign(new Error("3 attempts"), {
        reason: "maxRetriesExceeded",
        lastError: { statusCode: 429 },
      }),
      1,
    ],
    ["a throwing hook", new Error("ledger is down"), 1],
    ["a dropped connection", Object.assign(new Error("reset"), { code: "ECONNRESET" }), 2],
    ["a 503", Object.assign(new Error("down"), { statusCode: 503 }), 2],
    ["a timeout", new DOMException("late", "TimeoutError"), 2],
  ])("retries only what may pass: %s", async (_label, error, asks) => {
    const calls: Call[] = [];
    const jev = fakeJev(() => {
      throw error;
    }, calls);
    const failed = jevScorer({ jev })("q", cands("a"), new AbortController().signal);
    await expect(failed).rejects.toMatchObject({ candidateId: "d0", cause: error });
    expect(calls).toHaveLength(asks);
  });

  test("through rerank, one failed pair stops the pairs not yet asked", async () => {
    const calls: Call[] = [];
    const jev = fakeJev((p) => {
      if (p === "p0") throw new JevError("refused");
      return yes(0.5);
    }, calls);
    const r = await rerank(cands(...Array.from({ length: 100 }, (_, i) => `p${i}`)), {
      query: "q",
      scorer: jevScorer({ jev, concurrency: 4 }),
      candidate: (c) => c,
      timers: fakeTime(),
    });
    await Bun.sleep(5);
    expect(r.outcome).toMatchObject({ applied: false, reason: "scorer_error" });
    expect(calls.length).toBeLessThan(30);
  });

  test("an abort during a call does not ask again", async () => {
    const calls: Call[] = [];
    const controller = new AbortController();
    const jev = fakeJev(() => {
      controller.abort(new Error("enough"));
      throw new DOMException("late", "TimeoutError");
    }, calls);
    await expect(jevScorer({ jev })("q", cands("a"), controller.signal)).rejects.toThrow(/enough/);
    expect(calls).toHaveLength(1);
  });

  test("a pair's error names the candidate and keeps both failures", async () => {
    const down = Object.assign(new Error("down"), { statusCode: 503 });
    const denied = Object.assign(new Error("denied"), { statusCode: 403 });
    const jev = fakeJev((_p, attempt) => {
      throw attempt === 1 ? down : denied;
    });
    const err = await jevScorer({ jev })("q", cands("a"), new AbortController().signal).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(JevPairError);
    expect(err).toMatchObject({ candidateId: "d0", cause: denied, firstError: down });
    expect(err.message).toContain("candidate d0");
  });

  test("onRetry reports the scorer's second ask and the client's own retries", async () => {
    const seen: JevScorerRetry[] = [];
    const calls: Call[] = [];
    const down = Object.assign(new Error("down"), { statusCode: 503 });
    const jev = fakeJev((_p, attempt) => {
      if (attempt === 1) throw down;
      return yes(1);
    }, calls);
    const scorer = jevScorer({ jev, onRetry: (r) => seen.push(r) });
    await scorer("q", cands("a"), new AbortController().signal);
    expect(seen).toEqual([{ candidateId: "d0", by: "scorer", error: down }]);
    const slow = new Error("429");
    calls[0]?.options?.onRetry?.({
      attempt: 1,
      maxRetries: 2,
      delayMs: 10,
      failure: { kind: "status", status: 429, retryAfterMs: undefined },
      error: slow,
    });
    expect(seen[1]).toEqual({ candidateId: "d0", by: "client", error: slow });
  });

  test("used on its own, a failed pair stops the pairs not yet asked", async () => {
    const calls: Call[] = [];
    const jev = fakeJev((p) => {
      if (p === "p0") throw new JevError("refused");
      return yes(0.5);
    }, calls);
    const many = cands(...Array.from({ length: 100 }, (_, i) => `p${i}`));
    const failed = jevScorer({ jev, concurrency: 4 })("q", many, new AbortController().signal);
    await expect(failed).rejects.toBeInstanceOf(JevPairError);
    await Bun.sleep(5);
    expect(calls.length).toBeLessThan(30);
  });

  test("an already aborted signal asks nothing", async () => {
    const calls: Call[] = [];
    await expect(
      jevScorer({ jev: fakeJev(() => yes(1), calls) })("q", cands("a", "b"), AbortSignal.abort()),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  test("keeps at most `concurrency` pairs in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const jev: JevClient = {
      async evaluate() {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(1);
        inFlight--;
        return {
          answers: { relevant: yes(1) } as never,
          usage: { latencyMs: 1, inputTokens: 0, outputTokens: 0, marketCostUsd: null },
          model: null,
        };
      },
    };
    await jevScorer({ jev, concurrency: 3 })(
      "q",
      cands(..."abcdefgh"),
      new AbortController().signal,
    );
    expect(peak).toBe(3);
  });

  test("refuses a bad concurrency at build time", () => {
    expect(() => jevScorer({ jev: fakeJev(() => yes(1)), concurrency: 0 })).toThrow(/concurrency/);
    expect(() => jevScorer({ jev: fakeJev(() => yes(1)), concurrency: 1.5 })).toThrow(
      /concurrency/,
    );
  });
});
