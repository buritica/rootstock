import { describe, expect, test } from "bun:test";
import type { ChatRequest, ChatResult } from "../llm/openai.ts";
import { fakeTime } from "../serve/fakes.test-support.ts";
import { chatExpander, EXPAND_DEFAULT_PROMPT, readQueries } from "./chat.ts";
import {
  EXPAND_DEFAULT_MAX,
  EXPAND_DEFAULT_TIMEOUT_MS,
  type Expander,
  expandQuery,
} from "./expand.ts";

const answering =
  (...variants: unknown[]): Expander =>
  async () =>
    variants as string[];

function base(expander: Expander) {
  const time = fakeTime();
  return { time, opts: { expander, timers: time, now: () => time.monotonic() } };
}

describe("expandQuery", () => {
  test("puts the query first, then the rewordings in the expander's order", async () => {
    const { opts } = base(answering("spot instances eu-central-2", "preemptible VMs"));
    const r = await expandQuery("preemptible Frankfurt", opts);
    expect(r.queries).toEqual([
      "preemptible Frankfurt",
      "spot instances eu-central-2",
      "preemptible VMs",
    ]);
    expect(r.variants).toEqual(["spot instances eu-central-2", "preemptible VMs"]);
    expect(r.outcome).toMatchObject({ applied: true, added: 2 });
  });

  test("drops blanks, repeats, the query itself and long ones, folding case and spacing", async () => {
    const { opts } = base(
      answering("  PHI  ", "", "phi", "Health Data", "health   data", "x".repeat(11), "PII"),
    );
    const r = await expandQuery("health data", { ...opts, maxChars: 10 });
    expect(r.variants).toEqual(["PHI", "PII"]);
  });

  test("keeps at most max, default 3", async () => {
    expect(EXPAND_DEFAULT_MAX).toBe(3);
    const { opts } = base(answering("a", "b", "c", "d"));
    expect((await expandQuery("q", opts)).variants).toEqual(["a", "b", "c"]);
    expect((await expandQuery("q", { ...opts, max: 1 })).variants).toEqual(["a"]);
  });

  test("an expander that adds nothing new is applied with added 0", async () => {
    const { opts } = base(answering("Q", " q "));
    const r = await expandQuery("q", opts);
    expect(r.queries).toEqual(["q"]);
    expect(r.outcome).toMatchObject({ applied: true, added: 0 });
  });

  test("a blank query calls no expander", async () => {
    let calls = 0;
    const { opts } = base(async () => {
      calls++;
      return ["x"];
    });
    const r = await expandQuery("   ", opts);
    expect(calls).toBe(0);
    expect(r).toEqual({
      queries: ["   "],
      variants: [],
      outcome: { applied: true, added: 0, ms: 0 },
    });
  });

  test("a rejecting or throwing expander gives the query alone, with the error", async () => {
    const boom = new Error("boom");
    for (const expander of [
      async () => {
        throw boom;
      },
      (() => {
        throw boom;
      }) as Expander,
    ]) {
      const { opts } = base(expander);
      const r = await expandQuery("q", opts);
      expect(r.queries).toEqual(["q"]);
      expect(r.outcome).toMatchObject({ applied: false, reason: "expander_error", error: boom });
    }
  });

  test("an answer that is not a list of strings is bad_answer", async () => {
    for (const answer of [answering("a", 3), (async () => "a") as unknown as Expander]) {
      const { opts } = base(answer);
      const r = await expandQuery("q", opts);
      expect(r.queries).toEqual(["q"]);
      expect(r.outcome).toMatchObject({ applied: false, reason: "bad_answer" });
    }
  });

  test("the deadline wins, aborts the expander's signal, and swallows the late answer", async () => {
    let seen: AbortSignal | undefined;
    const late = Promise.withResolvers<readonly string[]>();
    const { time, opts } = base(async (_q, signal) => {
      seen = signal;
      return late.promise;
    });
    const pending = expandQuery("q", opts);
    await Promise.resolve();
    time.advance(EXPAND_DEFAULT_TIMEOUT_MS);
    const r = await pending;
    expect(r.queries).toEqual(["q"]);
    expect(r.outcome).toMatchObject({ applied: false, reason: "timeout" });
    expect(seen?.aborted).toBe(true);
    late.resolve(["too late"]);
  });

  test("the caller's abort, before or during, gives the query alone", async () => {
    const before = new AbortController();
    before.abort();
    const { opts } = base(answering("a"));
    expect((await expandQuery("q", { ...opts, signal: before.signal })).outcome).toMatchObject({
      applied: false,
      reason: "aborted",
    });

    const during = new AbortController();
    const never = base(() => new Promise<readonly string[]>(() => {}));
    const pending = expandQuery("q", { ...never.opts, signal: during.signal });
    during.abort(new Error("request over"));
    expect((await pending).outcome).toMatchObject({ applied: false, reason: "aborted" });
  });

  test("bad options are the caller's bug and throw", async () => {
    const { opts } = base(answering());
    await expect(expandQuery("q", { ...opts, max: 0 })).rejects.toThrow(RangeError);
    await expect(expandQuery("q", { ...opts, maxChars: 1.5 })).rejects.toThrow(RangeError);
    await expect(expandQuery("q", { ...opts, timeoutMs: 0 })).rejects.toThrow(RangeError);
  });
});

const result = (text: string): ChatResult => ({ text, model: "m", usage: null });

describe("chatExpander", () => {
  test("asks once at temperature 0 for JSON, with the query as the user's message", async () => {
    const requests: ChatRequest[] = [];
    const usage: ChatResult[] = [];
    const expander = chatExpander({
      chat: {
        complete: async (r) => {
          requests.push(r);
          return result('{"queries": ["PHI", "PII"]}');
        },
      },
      ask: 2,
      onUsage: (u) => usage.push(u),
    });
    expect(await expander("health data", new AbortController().signal)).toEqual(["PHI", "PII"]);
    expect(requests).toHaveLength(1);
    const [r] = requests;
    expect(r).toMatchObject({ temperature: 0, format: "json", maxTokens: 200 });
    expect(r?.messages[0]?.content).toBe(EXPAND_DEFAULT_PROMPT.replaceAll("{n}", "2"));
    expect(r?.messages[1]).toEqual({ role: "user", content: "health data" });
    expect(usage).toHaveLength(1);
  });

  test("an answer with no queries list throws, so expandQuery falls back", async () => {
    const expander = chatExpander({ chat: { complete: async () => result("no idea") } });
    const time = fakeTime();
    const r = await expandQuery("q", { expander, timers: time });
    expect(r.outcome).toMatchObject({ applied: false, reason: "expander_error" });
  });

  test("ask must be a positive integer", () => {
    expect(() => chatExpander({ chat: { complete: async () => result("") }, ask: 0 })).toThrow(
      RangeError,
    );
  });
});

describe("readQueries", () => {
  test("reads a fenced, wrapped or reasoning-led object, keeping strings only", () => {
    expect(readQueries('```json\n{"queries": ["a", 2, "b"]}\n```')).toEqual(["a", "b"]);
    expect(readQueries('<think>{"queries": ["no"]}</think>\nSure: {"queries": ["a"]}')).toEqual([
      "a",
    ]);
  });

  test("throws without an object, a parse or a list", () => {
    expect(() => readQueries("nothing")).toThrow("no JSON object");
    expect(() => readQueries("{nope}")).toThrow("does not parse");
    expect(() => readQueries('{"queries": "a"}')).toThrow('no "queries" list');
  });
});
