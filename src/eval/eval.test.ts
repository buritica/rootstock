import { describe, expect, test } from "bun:test";
import type { Hit } from "../graph/index.ts";
import {
  chatJudge,
  compareRecall,
  hitsToRanked,
  parseQuestionSet,
  QuestionSetError,
  questionSetHash,
  type Ranked,
  readVerdict,
  runJudged,
  runRecall,
} from "./index.ts";

const SET = parseQuestionSet({
  name: "synthetic",
  questions: [
    { id: "q1", question: "first?", expect: ["doc/a"], lang: "en" },
    {
      id: "q2",
      question: "segundo?",
      expect: [{ key: "doc/b", anchor: { start: 60, end: 90 } }],
      lang: "es",
    },
    {
      id: "q3",
      question: "two answers?",
      expect: ["doc/c", "doc/d"],
      lang: "en",
      extra: "dropped",
    },
    { id: "q4", question: "nothing?", expect: [], answerable: false, lang: "en" },
  ],
});

describe("parseQuestionSet", () => {
  test("types the set, keys as strings or objects, unknown fields dropped", () => {
    expect(SET.questions[0]?.expect).toEqual([{ key: "doc/a" }]);
    expect(SET.questions[3]?.answerable).toBe(false);
    expect(JSON.stringify(SET)).not.toContain("dropped");
  });
  test("lists every problem", () => {
    let err: unknown;
    try {
      parseQuestionSet({
        name: "",
        questions: [
          { id: "x", question: "?", expect: [] },
          { id: "x", question: "", expect: [{ key: "k", anchor: { start: 5, end: 1 } }] },
          { id: "y", question: "?", expect: ["k"], answerable: false },
        ],
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(QuestionSetError);
    expect((err as QuestionSetError).problems).toEqual([
      "name: a non-empty string",
      "questions[0].expect: a non-empty array (or answerable: false)",
      'questions[1].id: "x" twice',
      "questions[1].question: a non-empty string",
      "questions[1].expect[0].anchor: { start, end } numbers, start <= end",
      "questions[2].expect: empty when answerable is false",
    ]);
  });
  test("names a key, lang, tags and reference of the wrong type", () => {
    const bad = { id: "x", question: "?", expect: [{}], lang: 3, tags: ["a", 1], reference: "" };
    let problems: readonly string[] = [];
    try {
      parseQuestionSet({ name: "n", questions: [bad] });
    } catch (e) {
      problems = (e as QuestionSetError).problems;
    }
    expect(problems).toEqual([
      "questions[0].expect[0].key: a non-empty string",
      "questions[0].lang: a string",
      "questions[0].reference: a string",
      "questions[0].tags: an array of strings",
    ]);
    expect(() => parseQuestionSet(null)).toThrow(/questions: a non-empty array/);
  });
  test("the hash moves with any label", () => {
    const questions = SET.questions.map((q, i) =>
      i === 0 ? { ...q, expect: [{ key: "doc/z" }] } : q,
    );
    const moved = { ...SET, questions };
    expect(questionSetHash(moved)).not.toBe(questionSetHash(SET));
  });
});

const RESULTS: Record<string, Ranked[]> = {
  q1: [{ key: "doc/x" }, { key: "doc/a" }],
  q2: [
    { key: "doc/b", anchor: { start: 0, end: 30 } },
    { key: "doc/b", anchor: { start: 80, end: 120 } },
  ],
  q3: [{ key: "doc/c" }],
};

describe("runRecall", () => {
  test("scores ranks, anchors and partial recall; leaves out unanswerable questions", async () => {
    const r = await runRecall(SET, async (q) => RESULTS[q.id] ?? [], { ks: [1, 3] });
    expect(r.questions).toBe(3);
    expect(r.unanswerable).toEqual(["q4"]);
    expect(r.outcomes.map((o) => o.rank)).toEqual([2, 2, 1]);
    expect(r.hitAt).toEqual({ "1": 0.3333, "3": 1 });
    expect(r.recallAt["3"]).toBe(0.8333);
    expect(r.mrr).toBe(0.6667);
    expect(r.byLang.es?.hitAt["1"]).toBe(0);
  });
  test("an anchor tolerance widens the match", async () => {
    const r = await runRecall(SET, async (q) => RESULTS[q.id] ?? [], {
      ks: [1],
      anchorTolerance: 30,
    });
    expect(r.outcomes.find((o) => o.id === "q2")?.rank).toBe(1);
  });
  test("a search that throws is a miss with its error", async () => {
    const r = await runRecall(SET, async () => {
      throw new Error("down");
    });
    expect(r.errors).toBe(3);
    expect(r.hitAt["10"]).toBe(0);
    expect(r.outcomes[0]?.error).toBe("down");
  });
});

describe("compareRecall", () => {
  test("refuses bad cut-offs, and runs without the asked one or over another set", async () => {
    const none = async () => [];
    await expect(runRecall(SET, none, { ks: [0] })).rejects.toThrow("ks must be positive");
    const a = await runRecall(SET, none, { ks: [3] });
    expect(() => compareRecall(a, a, 5)).toThrow("k=5 not in both");
    const other = await runRecall({ ...SET, name: "other" }, none, { ks: [3] });
    expect(() => compareRecall(a, other)).toThrow("different sets");
    const deeper = await runRecall(SET, none, { ks: [3, 10] });
    expect(() => compareRecall(a, deeper)).toThrow("different depths");
    const looser = await runRecall(SET, none, { ks: [3], anchorTolerance: 5 });
    expect(() => compareRecall(a, looser)).toThrow("different depths or anchor tolerances");
  });
  test("names the questions that moved", async () => {
    const a = await runRecall(SET, async (q) => RESULTS[q.id] ?? [], { ks: [3] });
    const b = await runRecall(SET, async (q) => (q.id === "q1" ? [{ key: "doc/a" }] : []), {
      ks: [3],
    });
    const c = compareRecall(a, b, 3);
    expect(c.better).toEqual(["q1"]);
    expect(c.worse).toEqual(["q2", "q3"]);
    expect(c.hitAtDelta).toBe(-0.6667);
  });
});

describe("hitsToRanked", () => {
  test("keys by kind/slug and keeps the passage anchor", () => {
    const hits: Hit[] = [
      {
        entityId: "1",
        kind: "doc",
        slug: "a",
        name: "A",
        score: 1,
        passage: { idx: 0, text: "t", charStart: 0, charEnd: 1, anchor: { start: 1, end: 2 } },
      },
      { entityId: "2", kind: "doc", slug: "b", name: "B", score: 0.5 },
    ];
    expect(hitsToRanked(hits)).toEqual([
      { key: "doc/a", anchor: { start: 1, end: 2 } },
      { key: "doc/b" },
    ]);
  });
});

describe("judge", () => {
  test("readVerdict reads JSON, fenced or not, and fails what it cannot read", () => {
    expect(readVerdict('{"verdict":"partial","reason":"r"}')).toEqual({
      verdict: "partial",
      score: 0.5,
      reason: "r",
    });
    expect(readVerdict('```json\n{"verdict":"pass"}\n```').score).toBe(1);
    expect(readVerdict("nope").verdict).toBe("fail");
  });
  test("chatJudge sends the rubric and the passages, and versions by model", async () => {
    const sent: unknown[] = [];
    const chat = {
      model: "judge-1",
      complete: async (r: unknown) => {
        sent.push(r);
        return { text: '{"verdict":"pass","reason":"grounded"}' };
      },
    };
    const j = chatJudge({ chat });
    expect(j.version).not.toBe(chatJudge({ chat: { ...chat, model: "judge-2" } }).version);
    const report = await runJudged(SET, async () => ({ answer: "A", contexts: ["p1"] }), j);
    expect(report.score).toBe(1);
    expect(report.errors).toBe(0);
    expect(report.outcomes).toHaveLength(4);
    const last = JSON.stringify(sent.at(-1));
    expect(last).toContain("no answer in the corpus");
    expect(last).toContain("[1] p1");
  });
  test("chatJudge shows the judge the reference answer", async () => {
    let sent = "";
    const complete = async (r: object) => {
      sent = JSON.stringify(r);
      return { text: '{"verdict":"pass"}' };
    };
    const question = { id: "q", question: "?", expect: [{ key: "k" }], reference: "forty-two" };
    const j = chatJudge({ chat: { model: "m", complete } });
    expect((await j.judge({ question, answer: "A", contexts: [] })).reason).toBe("");
    expect(sent).toContain("Reference answer:\\nforty-two");
  });
  test("an answer that throws is a fail with its error", async () => {
    const j = chatJudge({ chat: { model: "m", complete: async () => ({ text: "{}" }) } });
    const r = await runJudged(
      SET,
      async () => {
        throw new Error("boom");
      },
      j,
    );
    expect(r.passRate).toBe(0);
    expect(r.errors).toBe(4);
    expect(r.outcomes[0]?.error).toBe("boom");
  });
});
