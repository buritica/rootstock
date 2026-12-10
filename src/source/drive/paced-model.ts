/**
 * Model reads paced and retried. A long scan is read in page ranges, several
 * at once (`office-extract`'s `chunkedPdfReader`), and every range is a paid
 * model call: one 429 used to fail the whole document and throw away the
 * ranges already paid for. `pacedModelClient` wraps the `ModelClient` a
 * reader posts through, so every call (each range, each halving, each
 * fallback model) spends a token from one bucket, waits out a throttle and
 * retries a 5xx, a timeout or a reset through `retry`'s envelope.
 */
import { type Pacer, pacedRetry, type RetryBudgets, retryAfterMs } from "../../retry/index.ts";
import { errorStatus, retryAfterHeader } from "./errors.ts";
import type { ModelClient } from "./read.ts";

/** Each model call may absorb 3 transient failures and 8 throttles. */
export const MODEL_READ_BUDGETS: RetryBudgets = { maxAttempts: 3, maxRateLimitWaits: 8 };
/** A throttle without `Retry-After` (Vertex sends none) waits this long… */
export const MODEL_RATE_LIMIT_WAIT_MS = 15_000;
/** …and no single wait exceeds this, however long the API asks for. */
const MAX_RATE_LIMIT_WAIT_MS = 60_000;

/** True for a model throttle: a 429, or a quota message when a wrapper hid the status. */
export function isModelRateLimit(err: unknown): boolean {
  if (errorStatus(err) === 429) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /RESOURCE_EXHAUSTED|Too Many Requests/i.test(message);
}

export interface PacedModelClientOptions {
  /** One bucket for every model call of the run; share it across readers to pace them together. */
  readonly limiter: Pacer;
  readonly sleep: (ms: number) => Promise<void>;
  /** Default `MODEL_READ_BUDGETS`. */
  readonly budgets?: RetryBudgets;
  /** Transient backoff for the given 1-based attempt. Default 2^attempt seconds. */
  readonly backoffMs?: (attempt: number) => number;
  /** Wait for a throttle with no `Retry-After`. Default `MODEL_RATE_LIMIT_WAIT_MS`. */
  readonly rateLimitWaitMs?: number;
  /** Hears each throttle wait and each transient retry, for the app's log. */
  readonly onRateLimit?: (info: { url: string; waitMs: number; waits: number }) => void;
  readonly onTransient?: (info: {
    url: string;
    status: number | null;
    attempt: number;
    backoffMs: number;
    error: unknown;
  }) => void;
}

/**
 * `client`, with every `request` paced by `limiter` and retried: a throttle
 * (429, `RESOURCE_EXHAUSTED`) waits and does not spend an attempt; a 5xx, a
 * timeout or a reset (no status) backs off and spends one; any other status
 * (400, 403, 404 for a missing model, which `vertexReader` must still see) is
 * rethrown untouched on the first try. Running out of either budget throws.
 */
export function pacedModelClient(client: ModelClient, o: PacedModelClientOptions): ModelClient {
  const fallbackWaitMs = o.rateLimitWaitMs ?? MODEL_RATE_LIMIT_WAIT_MS;
  return {
    request<T>(opts: Parameters<ModelClient["request"]>[0]) {
      return pacedRetry<{ data: T }>({
        what: `model read ${opts.url}`,
        limiter: o.limiter,
        budgets: o.budgets ?? MODEL_READ_BUDGETS,
        sleep: o.sleep,
        backoffMs: o.backoffMs ?? ((attempt) => 2 ** attempt * 1000),
        perform: async () => ({ kind: "ok", value: await client.request<T>(opts) }),
        classifyError: (err) => {
          if (isModelRateLimit(err)) {
            const waitMs = retryAfterMs(retryAfterHeader(err), {
              defaultMs: fallbackWaitMs,
              capMs: MAX_RATE_LIMIT_WAIT_MS,
            });
            return { kind: "rate_limited", waitMs };
          }
          const status = errorStatus(err);
          // ponytail: a full-length timeout retries like a reset (up to 3 x the read timeout, each maybe billed); stop retrying timeouts if model-read logs show ranges failing after repeated timeouts
          if (status === null || status >= 500) return { kind: "transient", error: err, status };
          return { kind: "fatal", error: err };
        },
        onRateLimit: o.onRateLimit
          ? ({ waitMs, waits }) => o.onRateLimit?.({ url: opts.url, waitMs, waits })
          : undefined,
        onTransient: o.onTransient
          ? (info) => o.onTransient?.({ url: opts.url, ...info })
          : undefined,
      });
    },
  };
}
