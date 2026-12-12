import { describe, expect, test } from "bun:test";
import {
  type JevAnswer,
  type JevCallOptions,
  type JevClient,
  type JevQuestion,
  noul,
} from "../../llm/jev.ts";
import type { RerankCandidate } from "../rerank.ts";
import { JEV_RELEVANCE_QUESTION, jevScorer } from "./jev.ts";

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
    expect(calls[0]?.options).toEqual({
      purpose: "bench",
      model: "small",
      abortSignal: controller.signal,
    });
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
      if (attempt === 1 && p === "throws") throw new Error("blip");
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

  test("an aborted signal asks nothing and does not retry", async () => {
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
