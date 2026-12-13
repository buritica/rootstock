/**
 * The eval kit (target §8): a question-set format whose hash freezes it, a
 * tier-1 recall runner over any search function (no model calls beyond the
 * search's own), an A/B comparison between two runs, and a judge interface
 * with an OpenAI-compatible chat judge for answer-level runs. The questions,
 * the search under test and the judge's model are the app's; a paid judge
 * run is the app owner's call.
 */
import { mapWithConcurrency } from "../concurrency/index.ts";
import type { Anchor, Hit } from "../graph/index.ts";
import { stableJson } from "../graph/sql.ts";
import { sha256Hex } from "../hash/index.ts";

/** What counts as answering a question: a record key, and optionally where in it. */
export interface Expected {
  /** The key the search's results are compared on (default `kind/slug`, see {@link hitsToRanked}). */
  readonly key: string;
  /** Where in the record, in its anchors' unit: a result must overlap it (with the run's tolerance). */
  readonly anchor?: Anchor;
}

export interface Question {
  readonly id: string;
  readonly question: string;
  /** Any records that answer it: one in the top k is a hit. Empty when `answerable` is false. */
  readonly expect: readonly Expected[];
  /**
   * False for a question the corpus should have no answer to: a good system
   * says so. Recall leaves it out (it is reported as `unanswerable`); a judge
   * grades the abstention. Default true.
   */
  readonly answerable?: boolean;
  /** The question's language code, for per-language reporting. */
  readonly lang?: string;
  readonly tags?: readonly string[];
  /** A reference answer, for a judge. */
  readonly reference?: string;
}

export interface QuestionSet {
  readonly name: string;
  readonly questions: readonly Question[];
}

/** A question set that does not parse: every problem found, one per line. */
export class QuestionSetError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`question set: ${problems.length} problem(s)\n${problems.join("\n")}`);
    this.name = "QuestionSetError";
    this.problems = problems;
  }
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isAnchor = (v: unknown): v is Anchor => {
  const a = v as { start?: unknown; end?: unknown } | null;
  return (
    typeof a?.start === "number" &&
    typeof a.end === "number" &&
    Number.isFinite(a.start) &&
    Number.isFinite(a.end) &&
    a.start <= a.end
  );
};

/**
 * Checks a question set (parsed JSON) and answers it typed: a name, unique
 * ids, a question and at least one expected key each, anchors with
 * `start <= end`. Unknown fields are dropped. Throws {@link QuestionSetError}.
 */
export function parseQuestionSet(json: unknown): QuestionSet {
  const problems: string[] = [];
  const o = json as { name?: unknown; questions?: unknown } | null;
  if (!isStr(o?.name)) problems.push("name: a non-empty string");
  if (!Array.isArray(o?.questions) || o.questions.length === 0)
    problems.push("questions: a non-empty array");
  const ids = new Set<string>();
  const questions: Question[] = [];
  for (const [i, raw] of (Array.isArray(o?.questions) ? o.questions : []).entries()) {
    const q = raw as Record<string, unknown> | null;
    const at = `questions[${i}]`;
    if (!isStr(q?.id)) problems.push(`${at}.id: a non-empty string`);
    else if (ids.has(q.id)) problems.push(`${at}.id: "${q.id}" twice`);
    else ids.add(q.id);
    if (!isStr(q?.question)) problems.push(`${at}.question: a non-empty string`);
    const expect: Expected[] = [];
    const answerable = q?.answerable !== false;
    if (q?.answerable !== undefined && typeof q.answerable !== "boolean")
      problems.push(`${at}.answerable: a boolean`);
    if (!Array.isArray(q?.expect ?? []) || (answerable && !(q?.expect as unknown[])?.length))
      problems.push(`${at}.expect: a non-empty array (or answerable: false)`);
    if (!answerable && Array.isArray(q?.expect) && q.expect.length > 0)
      problems.push(`${at}.expect: empty when answerable is false`);
    for (const [j, e] of (Array.isArray(q?.expect) ? q.expect : []).entries()) {
      const x = (typeof e === "string" ? { key: e } : e) as { key?: unknown; anchor?: unknown };
      if (!isStr(x?.key)) problems.push(`${at}.expect[${j}].key: a non-empty string`);
      else if (x.anchor !== undefined && !isAnchor(x.anchor))
        problems.push(`${at}.expect[${j}].anchor: { start, end } numbers, start <= end`);
      else
        expect.push({
          key: x.key,
          ...(x.anchor ? { anchor: { start: x.anchor.start, end: x.anchor.end } } : {}),
        });
    }
    if (q?.lang !== undefined && !isStr(q.lang)) problems.push(`${at}.lang: a string`);
    if (q?.reference !== undefined && !isStr(q.reference))
      problems.push(`${at}.reference: a string`);
    if (q?.tags !== undefined && !(Array.isArray(q.tags) && q.tags.every(isStr)))
      problems.push(`${at}.tags: an array of strings`);
    if (isStr(q?.id) && isStr(q?.question))
      questions.push({
        id: q.id,
        question: q.question,
        expect,
        ...(answerable ? {} : { answerable: false }),
        ...(isStr(q.lang) ? { lang: q.lang } : {}),
        ...(Array.isArray(q.tags) ? { tags: q.tags as string[] } : {}),
        ...(isStr(q.reference) ? { reference: q.reference } : {}),
      });
  }
  if (problems.length > 0) throw new QuestionSetError(problems);
  return { name: o?.name as string, questions };
}

/**
 * The set's hash: sha256 of its canonical JSON. Record it in the plan
 * before any judge runs, and with every run, so a changed label shows.
 */
export function questionSetHash(set: QuestionSet): string {
  return sha256Hex(stableJson(set));
}

/** One result as recall compares it: a record key and, when known, where in it. */
export interface Ranked {
  readonly key: string;
  readonly anchor?: Anchor;
}

/**
 * A search's hits as ranked results: the key is `kind/slug` unless `keyOf`
 * says otherwise, the anchor the passage's. Keeps every hit, so a record
 * that ranks twice (two passages) counts at its first rank.
 */
export function hitsToRanked(
  hits: readonly Hit[],
  keyOf: (h: Hit) => string = (h) => `${h.kind}/${h.slug}`,
): Ranked[] {
  return hits.map((h) => ({
    key: keyOf(h),
    ...(h.passage?.anchor ? { anchor: h.passage.anchor } : {}),
  }));
}

export interface RecallOptions {
  /** Cut-offs reported. Default 1, 3, 5, 10. */
  readonly ks?: readonly number[];
  /**
   * How far outside an expected anchor a result's anchor may fall and still
   * count, in the anchors' unit. Default 0 (they must overlap). A result
   * without an anchor never matches an expected one that has one.
   */
  readonly anchorTolerance?: number;
  /** Questions searched at once. Default 4. */
  readonly concurrency?: number;
}

export interface QuestionOutcome {
  readonly id: string;
  readonly lang: string | null;
  readonly tags: readonly string[];
  /** 1-based rank of the first result that answers it within the largest k, or null. */
  readonly rank: number | null;
  /** How many of its expected entries some result within the largest k answers. */
  readonly found: number;
  readonly expected: number;
  /** The search threw: counted as a miss, never dropped. */
  readonly error?: string;
}

export interface RecallSummary {
  readonly questions: number;
  /** Share of questions with an answering result in the top k. */
  readonly hitAt: Readonly<Record<string, number>>;
  /** Mean share of each question's expected entries found in the top k. */
  readonly recallAt: Readonly<Record<string, number>>;
  /** Mean reciprocal rank of the first answering result (0 for a miss). */
  readonly mrr: number;
  readonly errors: number;
}

/** Every rate above is over answerable questions; these were left out. */
export interface Unanswerable {
  readonly unanswerable: readonly string[];
}

export interface RecallReport extends RecallSummary, Unanswerable {
  readonly set: string;
  readonly setHash: string;
  readonly ks: readonly number[];
  /** The same summary per question language (`-` for none). */
  readonly byLang: Readonly<Record<string, RecallSummary>>;
  readonly outcomes: readonly QuestionOutcome[];
  /** Each question's per-k found counts, for {@link compareRecall}. */
  readonly foundAt: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

/** Whether `r` answers `e`. */
function answers(e: Expected, r: Ranked, tolerance: number): boolean {
  if (e.key !== r.key) return false;
  if (!e.anchor) return true;
  if (!r.anchor) return false;
  return r.anchor.start <= e.anchor.end + tolerance && r.anchor.end >= e.anchor.start - tolerance;
}

/**
 * Tier-1 recall: runs `search` on every question and scores the ranked
 * results against the expected keys (and anchors). Spends nothing the search
 * does not; a search that throws counts as a miss with its error kept.
 */
export async function runRecall(
  set: QuestionSet,
  search: (q: Question) => Promise<readonly Ranked[]>,
  opts: RecallOptions = {},
): Promise<RecallReport> {
  const ks = [...(opts.ks ?? [1, 3, 5, 10])].sort((a, b) => a - b);
  if (ks.length === 0 || !ks.every((k) => Number.isInteger(k) && k >= 1))
    throw new Error("runRecall: ks must be positive integers");
  const tolerance = opts.anchorTolerance ?? 0;
  const concurrency = opts.concurrency ?? 4;
  const maxK = ks[ks.length - 1] as number;
  const scored = set.questions.filter((q) => q.answerable !== false);
  const results = await mapWithConcurrency(scored, concurrency, async (q) => {
    try {
      return { q, ranked: (await search(q)).slice(0, maxK) };
    } catch (err) {
      return { q, ranked: [] as Ranked[], error: err instanceof Error ? err.message : String(err) };
    }
  });
  const outcomes: QuestionOutcome[] = [];
  const foundAt: Record<string, Record<string, number>> = {};
  for (const { q, ranked, error } of results) {
    // The rank at which each expected entry is first answered.
    const firstAt = q.expect.map((e) => {
      const i = ranked.findIndex((r) => answers(e, r, tolerance));
      return i < 0 ? null : i + 1;
    });
    const ranks = firstAt.filter((r): r is number => r !== null);
    foundAt[q.id] = Object.fromEntries(ks.map((k) => [k, ranks.filter((r) => r <= k).length]));
    outcomes.push({
      id: q.id,
      lang: q.lang ?? null,
      tags: q.tags ?? [],
      rank: ranks.length ? Math.min(...ranks) : null,
      found: ranks.length,
      expected: q.expect.length,
      ...(error !== undefined ? { error } : {}),
    });
  }
  const summarize = (os: readonly QuestionOutcome[]): RecallSummary => {
    const n = os.length || 1;
    const hitAt: Record<string, number> = {};
    const recallAt: Record<string, number> = {};
    for (const k of ks) {
      hitAt[k] = round(os.filter((o) => o.rank !== null && o.rank <= k).length / n);
      recallAt[k] = round(os.reduce((s, o) => s + (foundAt[o.id]?.[k] ?? 0) / o.expected, 0) / n);
    }
    return {
      questions: os.length,
      hitAt,
      recallAt,
      mrr: round(os.reduce((s, o) => s + (o.rank ? 1 / o.rank : 0), 0) / n),
      errors: os.filter((o) => o.error !== undefined).length,
    };
  };
  const langs = [...new Set(outcomes.map((o) => o.lang ?? "-"))].sort();
  return {
    set: set.name,
    setHash: questionSetHash(set),
    ks,
    ...summarize(outcomes),
    unanswerable: set.questions.filter((q) => q.answerable === false).map((q) => q.id),
    byLang: Object.fromEntries(
      langs.map((l) => [l, summarize(outcomes.filter((o) => (o.lang ?? "-") === l))]),
    ),
    outcomes,
    foundAt,
  };
}

export interface RecallComparison {
  readonly k: number;
  /** `b` minus `a`, for the shared k. */
  readonly hitAtDelta: number;
  readonly mrrDelta: number;
  /** Questions whose first answering rank is better in `b`, worse, or the same. */
  readonly better: readonly string[];
  readonly worse: readonly string[];
  readonly same: number;
}

/**
 * A/B between two runs of the same question set (raw search against a
 * graph search, say): deltas at `k` and the questions that moved. Refuses
 * runs over different sets.
 */
export function compareRecall(a: RecallReport, b: RecallReport, k = 3): RecallComparison {
  if (a.setHash !== b.setHash) throw new Error("compareRecall: the runs used different sets");
  if (!a.ks.includes(k) || !b.ks.includes(k)) throw new Error(`compareRecall: k=${k} not in both`);
  const rankOf = new Map(b.outcomes.map((o) => [o.id, o.rank]));
  const better: string[] = [];
  const worse: string[] = [];
  let same = 0;
  for (const o of a.outcomes) {
    const ra = o.rank ?? Number.POSITIVE_INFINITY;
    const rb = rankOf.get(o.id) ?? Number.POSITIVE_INFINITY;
    if (rb < ra) better.push(o.id);
    else if (rb > ra) worse.push(o.id);
    else same++;
  }
  return {
    k,
    hitAtDelta: round((b.hitAt[k] ?? 0) - (a.hitAt[k] ?? 0)),
    mrrDelta: round(b.mrr - a.mrr),
    better,
    worse,
    same,
  };
}

// --- judge -------------------------------------------------------------------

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
    const json = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")) as {
      verdict?: unknown;
      reason?: unknown;
    };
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
  const langs = [...new Set(outcomes.map((o) => o.lang ?? "-"))].sort();
  return {
    set: set.name,
    setHash: questionSetHash(set),
    judge: judge.version,
    score: mean(outcomes),
    passRate: round(
      outcomes.filter((o) => o.verdict.verdict === "pass").length / (outcomes.length || 1),
    ),
    byLang: Object.fromEntries(
      langs.map((l) => {
        const os = outcomes.filter((o) => (o.lang ?? "-") === l);
        return [l, { questions: os.length, score: mean(os) }];
      }),
    ),
    outcomes,
  };
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;
