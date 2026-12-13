/**
 * OpenAI-compatible clients: embeddings (`POST <baseUrl>/embeddings`) and
 * chat completions (`POST <baseUrl>/chat/completions`). The default wire
 * format for any model an app serves itself (llama-server, vLLM, Ollama's
 * `/v1`, TEI's OpenAI route) or rents (OpenAI and the providers that copy
 * its API). The model, its endpoint and the vector width are the app's; the
 * embedder fits the graph's `Embedder` shape, so `embedChunks`, the embed
 * slice and search take it as they take any other.
 */
import type { Embedder } from "../graph/chunks.ts";
import { isList, type Json, objectOf } from "../json.ts";
import { type Failure, type RetryPolicy, runAttempts } from "./call.ts";
import { LlmConfigError, LlmHttpError, LlmResponseError } from "./errors.ts";
import {
  INVALID_HEADER_CHARS,
  parseRetryAfter,
  scrubSecrets,
  transportError,
} from "./transport.ts";

/** Retries 408, 429 and 5xx answers and transport failures: 3 more attempts, 0.5 s then doubling, `Retry-After` honoured up to 30 s. */
export const OPENAI_DEFAULT_RETRY: RetryPolicy = Object.freeze({
  maxRetries: 3,
  backoffMs: (n: number) => 500 * 2 ** (n - 1),
  retryable: (f: Failure) =>
    (f.kind === "status" && (f.status === 408 || f.status === 429 || f.status >= 500)) ||
    f.kind === "transport",
  retryAfterCapMs: 30_000,
});

export interface OpenAiConnection {
  /** Up to and including the version segment, e.g. `http://127.0.0.1:8081/v1`. */
  readonly baseUrl: string;
  /** Sent as `Authorization: Bearer <apiKey>`. A local server usually needs none. */
  readonly apiKey?: string | undefined;
  /** Defaults to the global `fetch`, read at call time. */
  readonly fetch?: typeof fetch | undefined;
  /** More headers on every request. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** One attempt's time budget. Default 60 s. */
  readonly timeoutMs?: number | undefined;
  /** Default {@link OPENAI_DEFAULT_RETRY}; `{ ...OPENAI_DEFAULT_RETRY, maxRetries: 0 }` for none. */
  readonly retry?: RetryPolicy | undefined;
  /** Waits between attempts; a test passes a fake. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** Removes the connection's key from text bound for an error. An answer is never scrubbed: a placeholder key ("none") may be a word in it. */
const scrubOf = (c: OpenAiConnection) => (text: string) =>
  scrubSecrets(text, c.apiKey ? [c.apiKey] : [], "<redacted>");

/** One POST, retried by policy; resolves the parsed JSON of a 2xx answer. */
async function post(
  c: OpenAiConnection,
  path: string,
  method: string,
  body: object,
): Promise<Json> {
  if (c.apiKey !== undefined && INVALID_HEADER_CHARS.test(c.apiKey)) {
    throw new LlmConfigError(`${method}: the API key holds characters a header cannot carry`);
  }
  const url = `${c.baseUrl.replace(/\/+$/, "")}${path}`;
  const scrub = scrubOf(c);
  const timeoutMs = c.timeoutMs ?? 60_000;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(c.headers ?? {}),
    ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}),
  };
  const result = await runAttempts(
    {
      method,
      policy: c.retry ?? OPENAI_DEFAULT_RETRY,
      ...(c.sleep ? { sleep: c.sleep } : {}),
    },
    async () => {
      const f = c.fetch ?? fetch;
      let res: Response;
      try {
        res = await f(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw transportError(err, method, scrub);
      }
      if (!res.ok) {
        throw new LlmHttpError(
          method,
          res.status,
          scrub(await res.text().catch(() => "")),
          parseRetryAfter(res.headers.get("retry-after")),
        );
      }
      const text = await res.text().catch((err) => {
        throw transportError(err, method, scrub);
      });
      try {
        return JSON.parse(text) as Json;
      } catch {
        throw new LlmResponseError(
          `${method}: the answer is not JSON`,
          "unreadable",
          scrub(text).slice(0, 2_000),
        );
      }
    },
  );
  if (!result.ok) throw result.error;
  return result.value;
}

export interface OpenAiEmbedderOptions extends OpenAiConnection {
  /** Sent as `model`, and stamped on every stored vector. */
  readonly model: string;
  /** The vector width the model answers with, and the graph's `dims`. */
  readonly dims: number;
  /**
   * Send `dimensions` in the request, for a model that shortens its vectors
   * on request (OpenAI's text-embedding-3). Off by default: most served
   * models refuse or ignore it.
   */
  readonly sendDimensions?: boolean | undefined;
  /** Texts per request. Default 64. */
  readonly maxBatch?: number | undefined;
  /**
   * Put before every text, for a model trained with task prefixes
   * (`search_query: ` and `search_document: `, `query: ` and `passage: `).
   * Build one embedder per prefix with the same `model`: one for chunks,
   * one for search queries. A vector is stamped with `model` alone, so after
   * changing the document prefix delete that model's stored vectors: nothing
   * else marks them stale.
   */
  readonly prefix?: string | undefined;
}

/**
 * An `Embedder` over an OpenAI-compatible `/embeddings` endpoint. Answers
 * one vector per text in order, each checked to be `dims` finite numbers:
 * a server that answers another count or width fails the call, so a
 * misconfigured model never writes vectors of the wrong space.
 */
export function openAiEmbedder(o: OpenAiEmbedderOptions): Embedder {
  const maxBatch = o.maxBatch ?? 64;
  if (!Number.isInteger(o.dims) || o.dims < 1) throw new LlmConfigError("openAiEmbedder: dims");
  if (!Number.isInteger(maxBatch) || maxBatch < 1)
    throw new LlmConfigError("openAiEmbedder: maxBatch");
  if (o.model === "") throw new LlmConfigError("openAiEmbedder: model");
  const prefix = o.prefix ?? "";
  return Object.freeze({
    model: o.model,
    dims: o.dims,
    async embed(texts: readonly string[]): Promise<number[][]> {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += maxBatch) {
        const batch = texts.slice(i, i + maxBatch).map((t) => prefix + t);
        const json = await post(o, "/embeddings", "embeddings", {
          model: o.model,
          input: batch,
          encoding_format: "float",
          ...(o.sendDimensions ? { dimensions: o.dims } : {}),
        });
        out.push(...readEmbeddings(json, batch.length, o.dims, scrubOf(o)));
      }
      return out;
    },
  });
}

/** The vectors of an `/embeddings` answer, in input order, each checked. `scrub` cleans the body an error quotes. */
export function readEmbeddings(
  json: Json,
  count: number,
  dims: number,
  scrub: (text: string) => string = (t) => t,
): number[][] {
  const body = () => scrub(JSON.stringify(json)).slice(0, 2_000);
  const data = objectOf(json).data;
  if (!isList(data) || data.length !== count) {
    throw new LlmResponseError(
      `embeddings: expected ${count} vectors, got ${isList(data) ? data.length : "none"}`,
      "missing",
      body(),
    );
  }
  const out: number[][] = new Array(count);
  data.forEach((item, pos) => {
    const d = objectOf(item);
    const index = typeof d.index === "number" ? d.index : pos;
    const v = d.embedding;
    const ok =
      Number.isInteger(index) &&
      index >= 0 &&
      index < count &&
      out[index] === undefined &&
      isList(v) &&
      v.length === dims &&
      v.every((x) => typeof x === "number" && Number.isFinite(x));
    if (!ok) {
      throw new LlmResponseError(
        `embeddings: item ${pos} is not ${dims} finite numbers at a fresh index`,
        "missing",
        body(),
      );
    }
    out[index] = v as readonly Json[] as number[];
  });
  return out;
}

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface ChatRequest {
  readonly messages: readonly ChatMessage[];
  /** Default 0: a judge or extractor should answer the same way twice. */
  readonly temperature?: number;
  readonly maxTokens?: number;
  /** `json`: ask for a JSON object (`response_format: { type: "json_object" }`). */
  readonly format?: "text" | "json";
}

export interface ChatResult {
  readonly text: string;
  /** The model the server says answered. */
  readonly model: string;
  readonly usage: { readonly promptTokens: number; readonly completionTokens: number } | null;
}

export interface OpenAiChat {
  readonly model: string;
  complete(request: ChatRequest): Promise<ChatResult>;
}

export interface OpenAiChatOptions extends OpenAiConnection {
  readonly model: string;
  /** False leaves `temperature` out of every request, for a model that refuses it (hosted reasoning models). Default true. */
  readonly sendTemperature?: boolean | undefined;
}

/** A chat-completions client over an OpenAI-compatible endpoint: one completion per call. */
export function openAiChat(o: OpenAiChatOptions): OpenAiChat {
  if (o.model === "") throw new LlmConfigError("openAiChat: model");
  return Object.freeze({
    model: o.model,
    async complete(r: ChatRequest): Promise<ChatResult> {
      const json = objectOf(
        await post(o, "/chat/completions", "chat", {
          model: o.model,
          messages: r.messages,
          ...(o.sendTemperature === false ? {} : { temperature: r.temperature ?? 0 }),
          ...(r.maxTokens !== undefined ? { max_tokens: r.maxTokens } : {}),
          ...(r.format === "json" ? { response_format: { type: "json_object" } } : {}),
        }),
      );
      const [choice] = isList(json.choices) ? json.choices : [];
      const text = objectOf(objectOf(choice).message).content;
      if (typeof text !== "string") {
        throw new LlmResponseError(
          "chat: no message content",
          "missing",
          scrubOf(o)(JSON.stringify(json)).slice(0, 2_000),
        );
      }
      const u = objectOf(json.usage);
      return {
        text,
        model: typeof json.model === "string" ? json.model : o.model,
        usage:
          typeof u.prompt_tokens === "number" && typeof u.completion_tokens === "number"
            ? { promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens }
            : null,
      };
    },
  });
}
