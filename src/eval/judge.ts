/** Answer-level eval: the judge interface, a judge over a chat model, and its runner. */
import { mapWithConcurrency } from "../concurrency/index.ts";
import { stableJson } from "../graph/sql.ts";
import { sha256Hex } from "../hash/index.ts";
import { type Json, objectOf } from "../json.ts";
import { type Question, type QuestionSet, questionSetHash } from "./question-set.ts";
import { perLanguage, round } from "./stats.ts";

export interface JudgeInput {
  readonly question: Question;
  readonly answer: string;
  /** The passages the answer was built from, as the model saw them. */
  readonly contexts: readonly string[];
}

export interface Verdict {
  /** 0 to 1. */
  readonly score: number;
  readonly verdict: "pass" | "partial" | "fail";
  readonly reason: string;
}

export interface Judge {
  /** Changes when the prompt or the model does: record it with every run. */
  readonly version: string;
  judge(input: JudgeInput): Promise<Verdict>;
}

/** The chat a judge needs: an OpenAI-compatible client (`openAiChat`) fits. */
export interface JudgeChat {
  readonly model: string;
  complete(r: {
    readonly messages: readonly { readonly role: "system" | "user"; readonly content: string }[];
    readonly temperature?: number;
    readonly format?: "json";
  }): Promise<{ readonly text: string }>;
}

/** The default rubric: grounded, complete, and honest about what the passages do not say. */
export const DEFAULT_RUBRIC = `You grade an answer to a question, given the passages it was built from and, when present, a reference answer.
When the question is marked as having no answer in the corpus: pass when the answer says the sources do not cover it, fail when it answers anyway.
pass: the answer is correct, supported by the passages, and answers what was asked.
partial: it is correct but incomplete, or partly unsupported.
fail: it is wrong, unsupported by the passages, or does not answer. An honest "the sources do not say" is a pass only when the passages indeed do not say.
Answer with JSON only: {"verdict": "pass" | "partial" | "fail", "reason": "<one sentence>"}.`;

const SCORE = { pass: 1, partial: 0.5, fail: 0 } as const;

/**
 * A judge over a chat model at temperature 0, asking for JSON. Its
 * `version` hashes the rubric and the model, so a run records which judge
 * graded it. Each call costs one completion.
 */
export function chatJudge(o: { readonly chat: JudgeChat; readonly rubric?: string }): Judge {
  const rubric = o.rubric ?? DEFAULT_RUBRIC;
  return {
    version: sha256Hex(stableJson({ rubric, model: o.chat.model })).slice(0, 12),
    async judge(input) {
      const passages = input.contexts.map((c, i) => `[${i + 1}] ${c}`).join("\n\n");
      const reference = input.question.reference
        ? `\n\nReference answer:\n${input.question.reference}`
        : "";
      const none =
        input.question.answerable === false
          ? "\n\n(This question has no answer in the corpus.)"
          : "";
      const { text } = await o.chat.complete({
        temperature: 0,
        format: "json",
        messages: [
          { role: "system", content: rubric },
          {
            role: "user",
            content: `Question:\n${input.question.question}${none}${reference}\n\nPassages:\n${passages}\n\nAnswer:\n${input.answer}`,
          },
        ],
      });
      return readVerdict(text);
    },
  };
}

/** A judge's JSON answer as a verdict; an unreadable one is a `fail` that says so. */
export function readVerdict(text: string): Verdict {
  try {
    const json = objectOf(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")) as Json);
    const v = json.verdict;
    if (v === "pass" || v === "partial" || v === "fail") {
      return {
        verdict: v,
        score: SCORE[v],
        reason: typeof json.reason === "string" ? json.reason : "",
      };
    }
  } catch {
    // fall through
  }
  return { verdict: "fail", score: 0, reason: `unreadable judge answer: ${text.slice(0, 200)}` };
}

export interface JudgedOutcome {
  readonly id: string;
  readonly lang: string | null;
  readonly verdict: Verdict;
  readonly error?: string;
}

export interface JudgedReport {
  readonly set: string;
  readonly setHash: string;
  readonly judge: string;
  /** Mean score, 0 to 1. */
  readonly score: number;
  readonly passRate: number;
  /** Questions whose answer or grading threw. Each scores 0, so check this before reading the score. */
  readonly errors: number;
  readonly byLang: Readonly<Record<string, { questions: number; score: number }>>;
  readonly outcomes: readonly JudgedOutcome[];
}

/**
 * Answer-level eval: `answer` produces an answer and its passages per
 * question (the app's own pipeline), and the judge grades each. A question
 * whose answer or grading throws is a `fail` with the error kept.
 */
export async function runJudged(
  set: QuestionSet,
  answer: (
    q: Question,
  ) => Promise<{ readonly answer: string; readonly contexts: readonly string[] }>,
  judge: Judge,
  opts: { readonly concurrency?: number } = {},
): Promise<JudgedReport> {
  const outcomes = await mapWithConcurrency(
    [...set.questions],
    opts.concurrency ?? 2,
    async (q) => {
      try {
        const a = await answer(q);
        return {
          id: q.id,
          lang: q.lang ?? null,
          verdict: await judge.judge({ question: q, ...a }),
        };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return {
          id: q.id,
          lang: q.lang ?? null,
          verdict: { verdict: "fail" as const, score: 0, reason: "error" },
          error,
        };
      }
    },
  );
  const mean = (os: readonly JudgedOutcome[]) =>
    round(os.reduce((s, o) => s + o.verdict.score, 0) / (os.length || 1));
  return {
    set: set.name,
    setHash: questionSetHash(set),
    judge: judge.version,
    score: mean(outcomes),
    passRate: round(
      outcomes.filter((o) => o.verdict.verdict === "pass").length / (outcomes.length || 1),
    ),
    errors: outcomes.filter((o) => o.error !== undefined).length,
    byLang: perLanguage(outcomes, (os) => ({ questions: os.length, score: mean(os) })),
    outcomes,
  };
}
