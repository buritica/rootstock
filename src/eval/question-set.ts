/** The question-set format: what a set holds, its parser, and the hash that freezes it. */
import type { Anchor } from "../graph/index.ts";
import { stableJson } from "../graph/sql.ts";
import { sha256Hex } from "../hash/index.ts";
import { isList, type Json, type JsonObject, objectOf } from "../json.ts";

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

const isStr = (v: Json | undefined): v is string => typeof v === "string" && v.trim() !== "";
const isNum = (v: Json | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/** Reads one `expect` entry (a key, or `{ key, anchor? }`), reporting what is wrong with it. */
function readExpected(raw: Json, at: string, problems: string[]): Expected[] {
  const { key, anchor } = isStr(raw) ? { key: raw } : objectOf(raw);
  if (!isStr(key)) {
    problems.push(`${at}.key: a non-empty string`);
    return [];
  }
  if (anchor === undefined) return [{ key }];
  const { start, end } = objectOf(anchor);
  if (isNum(start) && isNum(end) && start <= end) return [{ key, anchor: { start, end } }];
  problems.push(`${at}.anchor: { start, end } numbers, start <= end`);
  return [];
}

/** Reads a question's `expect` against its `answerable`. */
function readExpect(q: JsonObject, at: string, problems: string[]): Expected[] {
  const answerable = q.answerable !== false;
  const list = isList(q.expect) ? q.expect : [];
  const wrongType = q.expect !== undefined && !isList(q.expect);
  if (wrongType || (answerable && list.length === 0))
    problems.push(`${at}.expect: a non-empty array (or answerable: false)`);
  if (!answerable && list.length > 0) problems.push(`${at}.expect: empty when answerable is false`);
  return list.flatMap((e, j) => readExpected(e, `${at}.expect[${j}]`, problems));
}

/** Reads one question, reporting every problem; what it answers counts only when there is none. */
function readQuestion(raw: Json, at: string, ids: Set<string>, problems: string[]): Question {
  const q = objectOf(raw);
  const { id, question, answerable, lang, tags, reference } = q;
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(`${at}.${problem}`);
  };
  check(isStr(id), "id: a non-empty string");
  if (isStr(id)) {
    check(!ids.has(id), `id: "${id}" twice`);
    ids.add(id);
  }
  check(isStr(question), "question: a non-empty string");
  check(answerable === undefined || typeof answerable === "boolean", "answerable: a boolean");
  const expect = readExpect(q, at, problems);
  check(lang === undefined || isStr(lang), "lang: a string");
  check(reference === undefined || isStr(reference), "reference: a string");
  const strings = isList(tags) ? tags.filter(isStr) : [];
  check(
    tags === undefined || (isList(tags) && strings.length === tags.length),
    "tags: an array of strings",
  );
  return {
    id: isStr(id) ? id : "",
    question: isStr(question) ? question : "",
    expect,
    ...(answerable === false ? { answerable } : {}),
    ...(isStr(lang) ? { lang } : {}),
    ...(isList(tags) ? { tags: strings } : {}),
    ...(isStr(reference) ? { reference } : {}),
  };
}

/**
 * Checks a question set (parsed JSON) and answers it typed: a name, unique
 * ids, a question and at least one expected key each, anchors with
 * `start <= end`. Unknown fields are dropped. Throws {@link QuestionSetError}.
 */
export function parseQuestionSet(json: Json): QuestionSet {
  const problems: string[] = [];
  const { name, questions } = objectOf(json);
  if (!isStr(name)) problems.push("name: a non-empty string");
  const list = isList(questions) ? questions : [];
  if (list.length === 0) problems.push("questions: a non-empty array");
  const ids = new Set<string>();
  const read = list.map((raw, i) => readQuestion(raw, `questions[${i}]`, ids, problems));
  if (!isStr(name) || problems.length > 0) throw new QuestionSetError(problems);
  return { name, questions: read };
}

/**
 * The set's hash: sha256 of its canonical JSON. Record it in the plan
 * before any judge runs, and with every run, so a changed label shows.
 */
export function questionSetHash(set: QuestionSet): string {
  return sha256Hex(stableJson(set));
}
