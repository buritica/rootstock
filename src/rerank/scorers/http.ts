// A scorer over a reranking model served behind HTTP. One named request and
// response shape per server family; each is checked against its own fixture.

import { mapWithConcurrency } from "../../concurrency/map-with-concurrency.ts";
import type { RerankCandidate, Scorer } from "../rerank.ts";
import { stopOnFailure } from "./stop-on-failure.ts";

/**
 * The server families this adapter speaks. `tei` is Hugging Face's Text
 * Embeddings Inference `/rerank` (the usual way to serve an open-weight
 * cross-encoder locally): `{ query, texts, truncate? }` in, `[{ index, score }]`
 * out. `documents` is the `/v1/rerank` shape llama-server, vLLM, Jina and
 * Cohere share: `{ model?, query, documents, top_n }` in,
 * `{ results: [{ index, relevance_score }] }` out.
 */
export type RerankHttpShape = "tei" | "documents";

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
  /** Requests in flight at once in one rerank, not across reranks. Default 4. */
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
  /** The `documents` shape's `model`, for a server that serves more than one. */
  readonly model?: string;
}

/**
 * A request the server answered with a non-2xx status, or a body that is not
 * JSON or has the wrong shape. `status` is the response's, so a bad body
 * carries its 2xx. The message names the batch by candidate positions.
 */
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
  return async (query, candidates, caller) => {
    const batches: Batch[] = [];
    for (let i = 0; i < candidates.length; i += maxBatch) {
      batches.push({ from: i, candidates: candidates.slice(i, i + maxBatch) });
    }
    const scored = await stopOnFailure(caller, (signal) =>
      mapWithConcurrency(batches, concurrency, async (batch) => {
        signal.throwIfAborted();
        return postBatch(o, query, batch, signal);
      }),
    );
    return scored.flat();
  };
}

/** Candidates sent in one request, the first at position `from` of the whole list. */
interface Batch {
  readonly from: number;
  readonly candidates: readonly RerankCandidate[];
}

interface TeiRequest {
  query: string;
  texts: string[];
  truncate?: boolean;
  raw_scores?: boolean;
}

interface DocumentsRequest {
  model?: string;
  query: string;
  documents: string[];
  top_n: number;
}

/** The `documents` shape's answer, as {@link teiScores} reads TEI's. Exported for its fixture test. */
export function documentsScores(json: unknown, expected: number, from = 0): number[] | string {
  const results = (json as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return "its body has no results array";
  return teiScores(
    results.map((r) => {
      const { index, relevance_score } = (r ?? {}) as {
        index?: unknown;
        relevance_score?: unknown;
      };
      return { index, score: relevance_score };
    }),
    expected,
    from,
  );
}

async function postBatch(
  o: HttpRerankerOptions,
  query: string,
  { from, candidates }: Batch,
  signal: AbortSignal,
): Promise<number[]> {
  const texts = candidates.map((c) => c.text);
  let body: TeiRequest | DocumentsRequest;
  if (o.shape === "documents") {
    body = { query, documents: texts, top_n: texts.length };
    if (o.model !== undefined) body.model = o.model;
  } else {
    body = { query, texts };
    if (o.truncate !== undefined) body.truncate = o.truncate;
    if (o.rawScores !== undefined) body.raw_scores = o.rawScores;
  }
  const where = `for candidates ${from} to ${from + candidates.length - 1}`;
  const res = await o.fetch(o.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...o.headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new RerankHttpError(
      `rootstock httpReranker: ${o.shape} answered ${res.status} ${where}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      res.status,
    );
  }
  const answer = await res.json().catch((cause: Error) => {
    // Only a parse failure is the server's answer; an abort or a reset is not.
    if (!(cause instanceof SyntaxError)) throw cause;
    throw new RerankHttpError(
      `rootstock httpReranker: ${o.shape} answered ${res.status} ${where} with a body that is not JSON`,
      res.status,
      { cause },
    );
  });
  const scores =
    o.shape === "documents"
      ? documentsScores(answer, candidates.length, from)
      : teiScores(answer, candidates.length, from);
  if (typeof scores === "string") {
    throw new RerankHttpError(
      `rootstock httpReranker: ${o.shape} answered ${res.status} ${where}, but ${scores}`,
      res.status,
    );
  }
  return scores;
}

/**
 * TEI's answer, ranked by score, back in candidate order; or what is wrong
 * with it, with `index` given as a position in the whole list (`from` is the
 * batch's first). Exported for its fixture test.
 */
export function teiScores(json: unknown, expected: number, from = 0): number[] | string {
  if (!Array.isArray(json)) return "its body is not an array";
  const scores = new Map<number, number>();
  for (const rank of json) {
    const { index, score } = (rank ?? {}) as { index?: unknown; score?: unknown };
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= expected) {
      return `it ranks an index it was not sent: ${String(index)}`;
    }
    if (scores.has(index)) return `it ranks candidate ${from + index} twice`;
    if (typeof score !== "number" || !Number.isFinite(score)) {
      return `its score for candidate ${from + index} is ${String(score)}`;
    }
    scores.set(index, score);
  }
  const ordered: number[] = [];
  for (let i = 0; i < expected; i++) {
    const score = scores.get(i);
    if (score === undefined) return `it leaves out candidate ${from + i}`;
    ordered.push(score);
  }
  return ordered;
}
