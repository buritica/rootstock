import { type Failure, type RetryInfo, type RetryPolicy, runAttempts } from "./call.ts";

/**
 * A client for a decision model reached through the AI SDK's experimental
 * `evaluate` call (state in; typed answers out, with per-option
 * probabilities and a separate confidence; every question answered in one
 * request). The SDK call, the model and the key are injected, so rootstock
 * never imports the SDK and an app keeps its own key handling.
 *
 * Callers talk to three narrow question shapes (`choice`, `score`, `noul`)
 * and get normalized answers back. One unusable answer costs that one
 * question, never the request.
 */

/** The provider's cap on options in one choice question (and levels in one score question). */
export const JEV_MAX_CHOICE_OPTIONS = 255;

/**
 * One option's description: a plain string, or the provider's structured
 * form (`what` it covers, `not_for` what belongs to a sibling, `examples`).
 * The model reads the field names, which is why they are the provider's.
 */
export type JevCriterion =
  | string
  | {
      what?: string;
      not_for?: string;
      examples?: string[];
      [key: string]: unknown;
    };

/** A single-pick question. `criteria` maps each option to its description; the answer is one of its keys. */
export interface JevChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, JevCriterion>;
}

/** An ordered scale: `levels[0]` is the low end. The answer is a continuous value across the level indices. */
export interface JevScoreQuestion {
  type: "score";
  instructions: string;
  levels: string[];
}

/**
 * A yes/no question whose answer is a calibrated probability, never a bool
 * (the SDK calls it `boolean`). `criteria`, when given, describes what
 * true and false mean and is sent as is.
 */
export interface JevNoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: { true: string; false: string } | undefined;
}

export type JevQuestion = JevChoiceQuestion | JevScoreQuestion | JevNoulQuestion;

export function choice(
  instructions: string,
  criteria: Record<string, JevCriterion>,
): JevChoiceQuestion {
  return { type: "choice", instructions, criteria };
}

export function score(instructions: string, levels: string[]): JevScoreQuestion {
  return { type: "score", instructions, levels };
}

export function noul(
  instructions: string,
  criteria?: { true: string; false: string },
): JevNoulQuestion {
  return criteria === undefined
    ? { type: "noul", instructions }
    : { type: "noul", instructions, criteria };
}

export interface JevChoiceAnswer {
  type: "choice";
  choice: string;
  /** Finite probabilities for the question's own options; an option the response left out is absent. */
  probabilities: Record<string, number>;
  /** The provider's confidence for this question, or null when it stated none. Never a silent 0. */
  confidence: number | null;
}

export interface JevScoreAnswer {
  type: "score";
  /** The continuous value over the level indices. */
  score: number;
  /** `Math.round(score)` clamped into range, so every caller rounds the same way. */
  level: number;
  levelLabel: string;
  /** Per-level probabilities in level order; a level the response left out reads 0. */
  probabilities: number[];
  confidence: number | null;
}

export interface JevNoulAnswer {
  type: "noul";
  /** P(yes). The caller thresholds it; this module never does. */
  probability: number;
  confidence: number | null;
}

/** A question the response did not answer usably. The request's other answers stand. */
export interface JevErrorAnswer {
  type: "error";
  error: string;
}

export type JevAnswer = JevChoiceAnswer | JevScoreAnswer | JevNoulAnswer | JevErrorAnswer;

export interface JevUsage {
  latencyMs: number;
  /**
   * Token counts, 0 when the response carried none. A call recovered from the
   * SDK's answer validation error always reads 0 here: that error carries no
   * usage, though the provider billed the call.
   */
  inputTokens: number;
  outputTokens: number;
  /** The gateway's `marketCost` in USD, or null when it reported none (never 0 for "not stated"). */
  marketCostUsd: number | null;
}

export interface JevResult<K extends string = string> {
  answers: Record<K, JevAnswer>;
  usage: JevUsage;
  /**
   * The model id that answered: the provider's own `providerMetadata.typesafe.model`
   * when present, else the SDK's `response.modelId`, else null.
   */
  model: string | null;
}

/** Thrown for a request this client refuses before sending it. */
export class JevError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "JevError";
    this.status = status;
  }
}

/** The raw response this client reads, in the shape a record/replay layer stores. */
export interface JevRawResponse {
  answers: Record<string, unknown>;
  providerMetadata: unknown;
  usage: { inputTokens?: number; outputTokens?: number } | undefined;
  /**
   * Question ids the SDK's own answer validation rejected, with its message.
   * The SDK rejects the whole call for the first bad answer; this client
   * recovers the rest from the error's `data` and reports that one question
   * as an error answer.
   */
  sdkAnswerErrors?: Record<string, string>;
  /** The SDK's `response.modelId`, when the call returned normally. */
  responseModelId?: string;
}

/** What the client passes to the injected `evaluate`: the SDK's argument, minus anything left undefined. */
export interface JevEvaluateArgs {
  readonly model: unknown;
  readonly state: unknown;
  readonly questions: Record<string, unknown>;
  readonly maxRetries?: number;
  readonly abortSignal?: AbortSignal;
  readonly providerOptions?: unknown;
}

/** The SDK's `experimental_evaluate`, or anything with its shape. */
export type JevEvaluate = (args: JevEvaluateArgs) => Promise<{
  answers: unknown;
  providerMetadata?: unknown;
  usage?: { inputTokens?: number; outputTokens?: number } | undefined;
  response?: { modelId?: unknown } | undefined;
}>;

/** The canonical request a record/replay layer keys on: the serialized state and the SDK questions. */
export interface JevRequest {
  readonly model: string;
  readonly state: string;
  readonly questions: Record<string, unknown>;
}

export interface JevClientOptions {
  readonly evaluate: JevEvaluate;
  /** Default model slug. */
  readonly model: string;
  /**
   * Builds the SDK model for a slug, once per attempt, so a key can be read
   * late and a missing one can throw there. Defaults to passing the slug
   * itself (the SDK then resolves it through its ambient gateway).
   */
  readonly resolveModel?: ((slug: string) => unknown) | undefined;
  /**
   * The client's own retry loop. When set, the SDK is told `maxRetries: 0`
   * and this policy decides. When unset, the SDK retries by its own rules and
   * a call's `maxRetries` is handed to it (undefined leaves the SDK default).
   */
  readonly retry?: RetryPolicy | undefined;
  /** Abort one `evaluate` call after this long, unless the call passes its own `abortSignal`. */
  readonly timeoutMs?: number | undefined;
  /** Sent with every call when set. */
  readonly providerOptions?: unknown;
  /** Refuse a state longer than this many characters once serialized. Unset, no limit. */
  readonly maxStateChars?: number | undefined;
  /**
   * Wraps the call, e.g. to record or replay it. Gets the canonical request
   * and the call to make; returns its raw response.
   */
  readonly around?:
    | ((request: JevRequest, call: () => Promise<JevRawResponse>) => Promise<JevRawResponse>)
    | undefined;
  /**
   * Called once per successful call, after the answers are normalized. Not
   * caught. Token counts read 0 for a call recovered from an SDK validation
   * error (see `JevUsage`). It also fires when `around` answered from a
   * recording without calling the SDK, with the recorded usage: an `around`
   * that replays must tell its accounting, or replays count as spend.
   */
  readonly onUsage?:
    | ((usage: JevUsage & { purpose: string | undefined; model: string }) => void)
    | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Monotonic milliseconds; defaults to `performance.now`. */
  readonly now?: (() => number) | undefined;
}

export interface JevCallOptions {
  /** What the call was for, handed to `onUsage`. */
  readonly purpose?: string | undefined;
  /** Model slug for this call. */
  readonly model?: string | undefined;
  /** Replaces the client's `timeoutMs` for this call. */
  readonly abortSignal?: AbortSignal | undefined;
  /** With a client `retry`, overrides its `maxRetries`; without one, handed to the SDK. */
  readonly maxRetries?: number | undefined;
  /** Called before each retry of the client's own `retry` loop. Without a client `retry` the SDK retries and this never fires. */
  readonly onRetry?: ((info: RetryInfo) => void) | undefined;
}

export interface JevClient {
  /**
   * One request: the state plus every question. Throws `JevError` for a
   * request it refuses, and the last error when the call itself failed.
   * A question answered unusably comes back as `{ type: "error" }`.
   */
  evaluate<K extends string>(
    state: unknown,
    questions: Record<K, JevQuestion>,
    options?: JevCallOptions,
  ): Promise<JevResult<K>>;
}

/**
 * Refuses what the provider would mangle rather than reject: no questions,
 * a choice or score with fewer than 2 or more than 255 options, or a state
 * over `maxStateChars`. Returns the serialized state.
 */
export function validateJevRequest(
  state: unknown,
  questions: Record<string, JevQuestion>,
  maxStateChars?: number,
): string {
  const entries = Object.entries(questions);
  if (entries.length === 0) throw new JevError("evaluateJev: no questions given");
  for (const [id, q] of entries) {
    if (q.type === "choice") {
      const n = Object.keys(q.criteria).length;
      if (n < 2) {
        throw new JevError(
          `evaluateJev: choice question "${id}" needs at least 2 options, got ${n}`,
        );
      }
      if (n > JEV_MAX_CHOICE_OPTIONS) {
        throw new JevError(
          `evaluateJev: choice question "${id}" has ${n} options, over Jev's ${JEV_MAX_CHOICE_OPTIONS} cap — send a top-K shortlist as options and the full directory in the state`,
        );
      }
    } else if (q.type === "score") {
      if (q.levels.length < 2) {
        throw new JevError(
          `evaluateJev: score question "${id}" needs at least 2 ordered levels, got ${q.levels.length}`,
        );
      }
      if (q.levels.length > JEV_MAX_CHOICE_OPTIONS) {
        throw new JevError(
          `evaluateJev: score question "${id}" has ${q.levels.length} levels, over Jev's ${JEV_MAX_CHOICE_OPTIONS} cap`,
        );
      }
    }
  }
  const serialized = typeof state === "string" ? state : JSON.stringify(state ?? null);
  if (maxStateChars !== undefined && serialized.length > maxStateChars) {
    throw new JevError(
      `evaluateJev: state is ${serialized.length} chars, over the ${maxStateChars}-char budget — window the document or drop context before calling`,
    );
  }
  return serialized;
}

/** Our question shapes as the SDK takes them: `noul` is `boolean`, a score's `levels` are its `criteria`. */
export function toSdkQuestions(questions: Record<string, JevQuestion>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "choice") {
      out[id] = { type: "choice", instructions: q.instructions, criteria: q.criteria };
    } else if (q.type === "score") {
      out[id] = { type: "score", instructions: q.instructions, criteria: q.levels };
    } else if (q.criteria === undefined) {
      out[id] = { type: "boolean", instructions: q.instructions };
    } else {
      out[id] = { type: "boolean", instructions: q.instructions, criteria: q.criteria };
    }
  }
  return out;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function confidenceFor(meta: unknown, questionId: string): number | null {
  const typesafe = (meta as { typesafe?: { confidence?: unknown } } | undefined)?.typesafe;
  const v = (typesafe?.confidence as Record<string, unknown> | undefined)?.[questionId];
  return isFiniteNumber(v) ? v : null;
}

/**
 * One raw answer in the narrow shape, or an error answer saying what was
 * wrong with it. Never throws: a new answer variant, a renamed field or a
 * missing answer costs that one question.
 */
export function normalizeAnswer(
  questionId: string,
  question: JevQuestion,
  raw: unknown,
  meta: unknown,
): JevAnswer {
  const confidence = confidenceFor(meta, questionId);
  if (raw === null || typeof raw !== "object") {
    return { type: "error", error: `no answer for question "${questionId}"` };
  }
  const obj = raw as Record<string, unknown>;

  if (question.type === "choice") {
    const picked = obj.choice;
    if (typeof picked !== "string" || !Object.hasOwn(question.criteria, picked)) {
      return {
        type: "error",
        error: `question "${questionId}": choice ${JSON.stringify(picked)} is not one of the given options`,
      };
    }
    const probabilities: Record<string, number> = {};
    const rawProbs = (obj.probabilities ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(question.criteria)) {
      const v = rawProbs[key];
      if (isFiniteNumber(v)) probabilities[key] = v;
    }
    return { type: "choice", choice: picked, probabilities, confidence };
  }

  if (question.type === "score") {
    const value = obj.score;
    if (!isFiniteNumber(value)) {
      return {
        type: "error",
        error: `question "${questionId}": score ${JSON.stringify(value)} is not a finite number`,
      };
    }
    const rawProbs = (obj.probabilities ?? {}) as Record<string, unknown>;
    const probabilities = question.levels.map((_, i) => {
      const v = rawProbs[String(i)];
      return isFiniteNumber(v) ? v : 0;
    });
    // Clamped before indexing: 2.4 on a 3-level scale must not read `undefined` as a label.
    const level = Math.min(question.levels.length - 1, Math.max(0, Math.round(value)));
    return {
      type: "score",
      score: value,
      level,
      levelLabel: question.levels[level] as string,
      probabilities,
      confidence,
    };
  }

  const probability = obj.probability;
  if (!isFiniteNumber(probability)) {
    return {
      type: "error",
      error: `question "${questionId}": probability ${JSON.stringify(probability)} is not a finite number`,
    };
  }
  return { type: "noul", probability, confidence };
}

const INVALID_RESPONSE_DATA = Symbol.for("vercel.ai.error.AI_InvalidResponseDataError");

/** The SDK's `InvalidResponseDataError`, recognized by its marker so rootstock need not import the SDK. */
export function isInvalidResponseDataError(err: unknown): err is Error & { data: unknown } {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as Record<symbol, unknown>)[INVALID_RESPONSE_DATA] === true
  );
}

/**
 * The partial response inside an SDK validation error that names one of
 * our questions (`Question "x" …`), or null: a whole-request shape error
 * names no question and leaves nothing worth trusting.
 */
export function recoverPartialResponse(
  err: unknown,
  sdkQuestions: Readonly<Record<string, unknown>>,
): JevRawResponse | null {
  if (!isInvalidResponseDataError(err)) return null;
  const data = err.data;
  if (typeof data !== "object" || data === null) return null;
  const named = /^Question "([^"]+)"/.exec(err.message)?.[1];
  if (named === undefined || !Object.hasOwn(sdkQuestions, named)) return null;
  return {
    answers: data as Record<string, unknown>,
    providerMetadata: undefined,
    usage: undefined,
    sdkAnswerErrors: { [named]: err.message },
  };
}

/**
 * The gateway's `marketCost` (a decimal string, sometimes a number) in USD,
 * or null when absent or unparseable, so a missing figure never reads as $0.
 */
export function readMarketCost(providerMetadata: unknown): number | null {
  const raw = (providerMetadata as { gateway?: { marketCost?: unknown } } | undefined)?.gateway
    ?.marketCost;
  const parsed =
    typeof raw === "string" && raw.trim() !== ""
      ? Number(raw)
      : isFiniteNumber(raw)
        ? raw
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function servedModel(raw: JevRawResponse): string | null {
  const typesafe = (raw.providerMetadata as { typesafe?: { model?: unknown } } | undefined)
    ?.typesafe?.model;
  if (typeof typesafe === "string" && typesafe !== "") return typesafe;
  return raw.responseModelId ?? null;
}

const NO_RETRY: RetryPolicy = { maxRetries: 0, backoffMs: () => 0, retryable: () => false };

/** A retryable failure for the SDK's errors: 429 or any 5xx. Anything unclassified is not retried. */
export function isStatusRetryable(failure: Failure): boolean {
  return failure.kind === "status" && (failure.status === 429 || failure.status >= 500);
}

export function jevClient(options: JevClientOptions): JevClient {
  const resolveModel = options.resolveModel ?? ((slug: string) => slug);
  const now = options.now ?? (() => performance.now());

  return {
    async evaluate<K extends string>(
      state: unknown,
      questions: Record<K, JevQuestion>,
      call: JevCallOptions = {},
    ): Promise<JevResult<K>> {
      const serializedState = validateJevRequest(state, questions, options.maxStateChars);
      const sdkQuestions = toSdkQuestions(questions);
      const slug = call.model ?? options.model;
      const ownRetry = options.retry !== undefined;

      const once = async (): Promise<JevRawResponse> => {
        const model = resolveModel(slug);
        const abortSignal =
          call.abortSignal ??
          (options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs));
        const sdkMaxRetries = ownRetry ? 0 : call.maxRetries;
        try {
          const result = await options.evaluate({
            model,
            state,
            questions: sdkQuestions,
            ...(sdkMaxRetries === undefined ? {} : { maxRetries: sdkMaxRetries }),
            ...(abortSignal === undefined ? {} : { abortSignal }),
            ...(options.providerOptions === undefined
              ? {}
              : { providerOptions: options.providerOptions }),
          });
          return {
            answers: result.answers as Record<string, unknown>,
            providerMetadata: result.providerMetadata,
            usage: result.usage,
            ...(typeof result.response?.modelId === "string"
              ? { responseModelId: result.response.modelId }
              : {}),
          };
        } catch (err) {
          const partial = recoverPartialResponse(err, sdkQuestions);
          if (partial !== null) return partial;
          throw err;
        }
      };

      const withRetry = async (): Promise<JevRawResponse> => {
        const attempted = await runAttempts(
          {
            method: "evaluate",
            policy: options.retry ?? NO_RETRY,
            maxRetries: ownRetry ? call.maxRetries : 0,
            sleep: options.sleep,
            now: options.now,
            onRetry: call.onRetry,
          },
          once,
        );
        if (attempted.ok) return attempted.value;
        throw attempted.error;
      };

      const started = now();
      const request: JevRequest = { model: slug, state: serializedState, questions: sdkQuestions };
      const raw = options.around ? await options.around(request, withRetry) : await withRetry();
      const latencyMs = now() - started;

      const answers = {} as Record<K, JevAnswer>;
      for (const [id, question] of Object.entries(questions) as [K, JevQuestion][]) {
        const sdkError = raw.sdkAnswerErrors?.[id];
        answers[id] =
          sdkError !== undefined
            ? { type: "error", error: sdkError }
            : normalizeAnswer(id, question, raw.answers?.[id], raw.providerMetadata);
      }
      const usage: JevUsage = {
        latencyMs,
        inputTokens: raw.usage?.inputTokens ?? 0,
        outputTokens: raw.usage?.outputTokens ?? 0,
        marketCostUsd: readMarketCost(raw.providerMetadata),
      };
      options.onUsage?.({ ...usage, purpose: call.purpose, model: slug });
      return { answers, usage, model: servedModel(raw) };
    },
  };
}
