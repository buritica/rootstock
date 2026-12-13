/**
 * The eval kit (target §8): a question-set format whose hash freezes it, a
 * tier-1 recall runner over any search function (no model calls beyond the
 * search's own), an A/B comparison between two runs, and a judge interface
 * with an OpenAI-compatible chat judge for answer-level runs. The questions,
 * the search under test and the judge's model are the app's; a paid judge
 * run is the app owner's call.
 */
export {
  chatJudge,
  DEFAULT_RUBRIC,
  type Judge,
  type JudgeChat,
  type JudgedOutcome,
  type JudgedReport,
  type JudgeInput,
  readVerdict,
  runJudged,
  type Verdict,
} from "./judge.ts";
export {
  type Expected,
  parseQuestionSet,
  type Question,
  type QuestionSet,
  QuestionSetError,
  questionSetHash,
} from "./question-set.ts";
export {
  compareRecall,
  hitsToRanked,
  type QuestionOutcome,
  type Ranked,
  type RecallComparison,
  type RecallOptions,
  type RecallReport,
  type RecallSummary,
  runRecall,
  type Unanswerable,
} from "./recall.ts";
