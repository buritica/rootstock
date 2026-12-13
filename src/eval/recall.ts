/** Tier-1 recall over any search function, and the A/B between two runs. */
import { mapWithConcurrency } from "../concurrency/index.ts";
import type { Anchor, Hit } from "../graph/index.ts";
import { type Expected, type Question, type QuestionSet, questionSetHash } from "./question-set.ts";
import { perLanguage, round } from "./stats.ts";

/** One result as recall compares it: a record key and, when known, where in it. */
export interface Ranked {
  readonly key: string;
  readonly anchor?: Anchor;
}

/**
 * A search's hits as ranked results: the key is `kind/slug` unless `keyOf`
 * says otherwise, the anchor the passage's. Keeps every hit, so a record
 * that ranks twice (two passages) counts at its first rank. `fused` holds one
 * passage per record: to score several anchors in one record, rank `legs.passages`.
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
  readonly anchorTolerance: number;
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
  return {
    set: set.name,
    setHash: questionSetHash(set),
    ks,
    anchorTolerance: tolerance,
    ...summarize(outcomes),
    unanswerable: set.questions.filter((q) => q.answerable === false).map((q) => q.id),
    byLang: perLanguage(outcomes, summarize),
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
 * runs that cannot be compared: different sets, largest cut-offs (a deeper
 * run finds more) or anchor tolerances.
 */
export function compareRecall(a: RecallReport, b: RecallReport, k = 3): RecallComparison {
  if (a.setHash !== b.setHash) throw new Error("compareRecall: the runs used different sets");
  if (a.ks.at(-1) !== b.ks.at(-1) || a.anchorTolerance !== b.anchorTolerance)
    throw new Error("compareRecall: the runs used different depths or anchor tolerances");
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
