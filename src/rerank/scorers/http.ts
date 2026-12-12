// A scorer over a reranking model served behind HTTP. One named request and
// response shape per server family; each is checked against its own fixture.

import { mapWithConcurrency } from "../../concurrency/map-with-concurrency.ts";
import type { RerankCandidate, Scorer } from "../rerank.ts";

/**
 * The server families this adapter speaks. `tei` is Hugging Face's Text
 * Embeddings Inference `/rerank` (the usual way to serve an open-weight
 * cross-encoder locally): `{ query, texts, truncate? }` in, `[{ index, score }]`
 * out. Hosted providers' shapes are not shipped yet.
 */
export type RerankHttpShape = "tei";

export interface HttpRerankerOptions {
  readonly fetch: typeof fetch;
  readonly shape: RerankHttpShape;
  /** The full endpoint, e.g. `http://127.0.0.1:8080/rerank`. */
  readonly url: string;
  /** Sent on every request, e.g. an authorization header. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Most candidates in one request. TEI refuses more than its
   * `--max-client-batch-size` (default 32) with a 413, so the default is 32.
   * Scores are per pair, so splitting does not change them.
   */
  readonly maxBatch?: number;
  /** Requests in flight at once. Default 4. */
  readonly concurrency?: number;
  /**
   * TEI's `truncate`: cut inputs past the model's limit instead of refusing
   * them. Unset leaves the server's `--auto-truncate`, whose default differs
   * between TEI versions. One refused passage fails the whole call, so set
   * this unless you know the server's setting.
   */
  readonly truncate?: boolean;
  /** TEI's `raw_scores`: logits instead of the default sigmoid scores. */
  readonly rawScores?: boolean;
}

/** A request the server answered with a non-2xx status, or a body that is not JSON or has the wrong shape. */
export class RerankHttpError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "RerankHttpError";
    this.status = status;
  }
}

export const TEI_DEFAULT_MAX_BATCH = 32;

/** A `Scorer` over a reranking server. Any failed request fails the whole call. */
export function httpReranker(o: HttpRerankerOptions): Scorer {
  const maxBatch = o.maxBatch ?? TEI_DEFAULT_MAX_BATCH;
  const concurrency = o.concurrency ?? 4;
  if (!Number.isInteger(maxBatch) || maxBatch < 1) {
    throw new RangeError(
      `rootstock httpReranker: maxBatch must be a positive integer, got ${maxBatch}`,
    );
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `rootstock httpReranker: concurrency must be a positive integer, got ${concurrency}`,
    );
  }
  return async (query, candidates, signal) => {
    const batches: (readonly RerankCandidate[])[] = [];
    for (let i = 0; i < candidates.length; i += maxBatch) {
      batches.push(candidates.slice(i, i + maxBatch));
    }
    const scored = await mapWithConcurrency(batches, concurrency, (batch) => {
      signal.throwIfAborted();
      return teiBatch(o, query, batch, signal);
    });
    return scored.flat();
  };
}

interface TeiRequest {
  query: string;
  texts: string[];
  truncate?: boolean;
  raw_scores?: boolean;
}

async function teiBatch(
  o: HttpRerankerOptions,
  query: string,
  batch: readonly RerankCandidate[],
  signal: AbortSignal,
): Promise<number[]> {
  const body: TeiRequest = { query, texts: batch.map((c) => c.text) };
  if (o.truncate !== undefined) body.truncate = o.truncate;
  if (o.rawScores !== undefined) body.raw_scores = o.rawScores;
  const res = await o.fetch(o.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...o.headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new RerankHttpError(
      `rootstock httpReranker: ${o.shape} answered ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      res.status,
    );
  }
  const answer = await res.json().catch((cause: Error) => {
    // Only a parse failure is the server's answer; an abort or a reset is not.
    if (!(cause instanceof SyntaxError)) throw cause;
    throw new RerankHttpError(
      `rootstock httpReranker: ${o.shape} answered ${res.status} with a body that is not JSON`,
      res.status,
      { cause },
    );
  });
  return teiScores(answer, batch.length);
}

/** TEI's answer, ranked by score, back in candidate order. Exported for its fixture test. */
export function teiScores(json: unknown, expected: number): number[] {
  if (!Array.isArray(json)) {
    throw new RerankHttpError("rootstock httpReranker: tei answer is not an array");
  }
  const scores = new Array<number | undefined>(expected).fill(undefined);
  for (const rank of json) {
    const { index, score } = (rank ?? {}) as { index?: unknown; score?: unknown };
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= expected) {
      throw new RerankHttpError(`rootstock httpReranker: tei rank has index ${String(index)}`);
    }
    if (scores[index as number] !== undefined) {
      throw new RerankHttpError(`rootstock httpReranker: tei ranked index ${index} twice`);
    }
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new RerankHttpError(
        `rootstock httpReranker: tei score for ${index} is ${String(score)}`,
      );
    }
    scores[index as number] = score;
  }
  const missing = scores.indexOf(undefined);
  if (missing !== -1) {
    throw new RerankHttpError(`rootstock httpReranker: tei left out index ${missing}`);
  }
  return scores as number[];
}
