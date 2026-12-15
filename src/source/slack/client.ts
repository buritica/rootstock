/**
 * The Slack Web API client: every call a read, paced by the caller's bucket,
 * retried through rootstock's `pacedRetry` envelope.
 *
 * WHAT IS SLACK-SHAPED, and so lives here rather than in the envelope: Slack
 * signals a rate limit both as HTTP 429 and as `ok:false
 * {error:"ratelimited"}` on a 200 (identical treatment; a 429 waits as long
 * as Slack asks, from its own budget, and Slack routinely asks for 60s and
 * more on Tier-3 methods, hence the 120s cap); a 5xx serves HTML and is
 * transient; a dropped connection or a body that times out mid-stream is
 * transient; so is an `ok:false` whose error word the caller lists in
 * `transientErrors` (none by default); every other refusal (`ok:false` with
 * any other error word, a 4xx) is this client's own `SlackApiError` and
 * fails on the first try. A client that gives up early reports a SHORT
 * listing, which a caller can read as "these no longer exist", so both
 * budgets end loudly.
 *
 * Every call carries a timeout, and cursor pagination has a page cap and
 * repeated-cursor detection (`paginateSlackCursor`), so a misbehaving
 * upstream is a loud error, not an infinite loop.
 *
 * `beforeAttempt` runs before every attempt and may throw to abandon the
 * request: an app turns a shutdown signal into an error at the next call
 * rather than at the end of a multi-hour backfill.
 */
import {
  type Pacer,
  pacedRetry,
  type RetryBudgets,
  retryAfterMs as sharedRetryAfterMs,
} from "../../retry/index.ts";
import { paginateSlackCursor } from "../../slack/paginate.ts";
import {
  cleanText,
  type RawMessage,
  type SlackMessage,
  type ToMessageOptions,
  toMessage,
} from "./message.ts";

export const SLACK_API = "https://slack.com/api";

/**
 * What one request may absorb: transient failures back off 2s, 4s, 8s, 16s;
 * a rate limit may make it wait twenty times (being throttled twenty times
 * is a slow day, not an outage).
 */
export const SLACK_BUDGETS: RetryBudgets = { maxAttempts: 5, maxRateLimitWaits: 20 };

/** Retry-After default and cap, in ms. */
export const SLACK_RETRY_AFTER = { defaultMs: 10_000, capMs: 120_000 } as const;

/** Tier-2 methods (conversations.list, users.list) allow about 20 a minute. */
export const SLACK_TIER2_RPS = 0.3;

/** The page cap on one cursor walk. */
export const SLACK_MAX_PAGES = 1_000;

export type LogEvent = (event: string, fields: Readonly<Record<string, unknown>>) => void;

// A constant so the words stay a plain string, outside the template that uses them.
const DOWNLOAD_FAILED = " fetch failed with HTTP ";

/**
 * This client's own refusal: never retried, unless its `code` is on the
 * caller's `transientErrors`. Its `name` stays `"Error"`, the
 * name these refusals carried before the class existed, so an app's goldens
 * of a thrown refusal do not move; tell it apart with `instanceof`.
 *
 * An `ok:false` answer carries Slack's own error word as `code`
 * (`not_in_channel`, `thread_not_found`), so a caller branches on it rather
 * than on the message's wording, and the scope Slack names as `needed` (it
 * sends one on `missing_scope`). Both are absent on every other refusal.
 */
export class SlackApiError extends Error {
  declare readonly code?: string;
  declare readonly needed?: string;
  constructor(message: string, detail?: { readonly code?: string; readonly needed?: string }) {
    super(message);
    if (detail?.code !== undefined) this.code = detail.code;
    if (detail?.needed !== undefined) this.needed = detail.needed;
  }
}

/** Milliseconds to wait from Slack's `Retry-After`, with Slack's own default and cap. */
export function slackRetryAfterMs(header: string | null): number {
  return sharedRetryAfterMs(header, SLACK_RETRY_AFTER);
}

/** A 429, or a 200 whose body says `ratelimited`. Reads a CLONE, so the caller's body is untouched. */
export async function isSlackRateLimited(res: Response): Promise<boolean> {
  if (res.status === 429) return true;
  if (!res.ok) return false;
  // ponytail: parses every 200 body twice; read the body once and pass it on if a users.list page passes 1 MB
  return res
    .clone()
    .json()
    .then((b) => (b as { error?: string }).error === "ratelimited")
    .catch(() => false);
}

/** What `beforeAttempt` is told about the request it may abandon. */
export type SlackRequest =
  | { readonly kind: "call"; readonly method: string }
  | { readonly kind: "download"; readonly url: string };

export interface SlackClientOptions {
  /** A bot token (xoxb-…). */
  readonly token: string;
  /** The HTTP call, once per attempt; pass a wrapper that reads the global lazily if tests swap it. */
  readonly http: (url: string, init: RequestInit) => Promise<Response>;
  /** A signal that aborts after `ms` (the platform's timeout signal). */
  readonly timeoutSignal: (ms: number) => RequestInit["signal"];
  /** The bucket every attempt spends from, unless a call names another. */
  readonly limiter: Pacer;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log?: LogEvent;
  /** Prefixes every error and halting message (`<name>: conversations.history ...`). Default `"slack"`. */
  readonly name?: string;
  readonly budgets?: RetryBudgets;
  /** Ceiling on one call. Default 30s. */
  readonly timeoutMs?: number;
  /** The transient backoff curve. Default 2^attempt seconds. */
  readonly backoffMs?: (attempt: number) => number;
  /** Runs before every attempt; throw to abandon the request. */
  readonly beforeAttempt?: (request: SlackRequest) => void;
  /** Default `SLACK_MAX_PAGES`. */
  readonly maxPages?: number;
  /**
   * `ok:false` error words retried like a 5xx (with the transient backoff and
   * budget) instead of refused at once: Slack's own server trouble, such as
   * `internal_error`, `fatal_error`, `service_unavailable`,
   * `request_timeout`. Default none, so every `ok:false` is final.
   * `ratelimited` is inert here: it is always a rate limit, on that budget.
   * List words only for reads: Slack says `fatal_error` may have partly
   * succeeded, so a write (`chat.postMessage`) retried on such a word may land twice.
   * Each retry logs `slack.upstream_error` `{method, code, attempt, backoffMs}`,
   * not `slack.upstream_5xx`; once the budget is spent the last `SlackApiError`
   * is thrown unchanged, with no log line for that final attempt.
   */
  readonly transientErrors?: ReadonlySet<string>;
  /**
   * How a `url_private` download names itself: `label` in errors and halting
   * messages (default `"download"`), `event` as the prefix of its log lines
   * (default `"slack.download"`, so `slack.download_rate_limited`).
   */
  readonly download?: { readonly label?: string; readonly event?: string };
}

/** Per-call override of the client's bucket (a Tier-2 method on its own, slower bucket). */
export interface CallOptions {
  readonly limiter?: Pacer;
}

/** A `conversations.history` span in Slack's own units: epoch-second strings, both bounds exclusive. */
export interface SlackSpan {
  readonly oldest: string;
  readonly latest?: string;
}

/** A canvas as `files.info` describes it. */
export interface SlackCanvas {
  readonly id: string;
  readonly title: string;
  /** Epoch seconds. */
  readonly createdAt: number;
  /** Epoch seconds, when Slack sends one. */
  readonly updatedAt?: number;
  readonly permalink: string;
}

export interface SlackWebClient {
  /** One Web API method: a form POST answered by JSON with `ok:true`. */
  call(
    method: string,
    params: Readonly<Record<string, string>>,
    options?: CallOptions,
  ): Promise<{ body: Record<string, unknown>; headers: Headers }>;
  /** A cursor-paginated method, the `key` array of every page concatenated. */
  paginate<T>(
    method: string,
    params: Readonly<Record<string, string>>,
    key: string,
    options?: CallOptions,
  ): Promise<T[]>;
  /**
   * A Bearer GET of a `url_private` (a canvas body, a file's bytes), read by
   * `read`. Anything `read` throws is retried as transient (a body that dies
   * mid-stream must be), so keep parsing and rendering outside it: a
   * deterministic parse error inside `read` costs every retry first.
   */
  download<T>(url: string, read: (res: Response) => Promise<T>, options?: CallOptions): Promise<T>;
  /**
   * A channel's messages in `span`: roots from `conversations.history` and,
   * for each root that reports replies, its thread from
   * `conversations.replies`, flattened. A broadcast reply arrives from both;
   * the composer dedupes by ts. Filtered by `toMessage`; `dropped` counts
   * what it filtered.
   */
  fetchMessages(
    channel: { readonly id: string; readonly name: string },
    span: SlackSpan,
    options?: ToMessageOptions,
  ): Promise<{ messages: SlackMessage[]; dropped: number }>;
  /**
   * File ids of the canvases attached to a channel: `conversations.info`'s
   * `properties.tabs[]` when it names any, else `files.list(types=canvas)`
   * scoped to the channel. Deduplicated.
   */
  canvasIds(channelId: string): Promise<string[]>;
  /**
   * One canvas's metadata off `files.info`, with the `url_private` its body
   * downloads from; null for a file `files.info` cannot fully describe
   * (no `created`, `permalink` or `url_private`).
   */
  canvasMeta(fileId: string): Promise<{ canvas: SlackCanvas; urlPrivate: string } | null>;
  /**
   * Every user id the workspace knows → display name, else real name, else
   * handle, else the id. Throws on an empty answer: rendering every speaker
   * as a raw id would rewrite every body.
   */
  userNames(options?: CallOptions): Promise<Map<string, string>>;
}

/**
 * A non-2xx answer (rate limits already handled): a 5xx is transient, any
 * other status is refused at once. The body is read now, not at exhaustion:
 * it is a one-shot stream, and the error the last attempt throws carries it.
 */
async function httpFailure(
  res: Response,
  prefix: string,
): Promise<{ kind: "transient"; status: number; error: SlackApiError }> {
  const snippet = await res.text().catch(() => "(unreadable body)");
  const error = new SlackApiError(`${prefix}${res.status}: ${snippet.slice(0, 200)}`);
  if (res.status >= 500) return { kind: "transient", status: res.status, error };
  throw error;
}

export function createSlackClient(o: SlackClientOptions): SlackWebClient {
  const name = o.name ?? "slack";
  const budgets = o.budgets ?? SLACK_BUDGETS;
  const timeoutMs = o.timeoutMs ?? 30_000;
  const backoffMs = o.backoffMs ?? ((attempt: number) => 2 ** attempt * 1000);
  const maxPages = o.maxPages ?? SLACK_MAX_PAGES;
  const transientErrors: ReadonlySet<string> = new Set(o.transientErrors ?? []);
  const downloadLabel = o.download?.label ?? "download";
  const downloadEvent = o.download?.event ?? "slack.download";
  const log: LogEvent = o.log ?? (() => {});
  const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
  // Our own refusals are final; a body that times out mid-stream, a reset
  // connection or a parse of a truncated body must retry like a 5xx.
  const classifyError = (err: unknown) =>
    err instanceof SlackApiError
      ? ({ kind: "fatal", error: err } as const)
      : ({ kind: "transient", error: err, status: null } as const);

  const call: SlackWebClient["call"] = (method, params, options) =>
    pacedRetry<{ body: Record<string, unknown>; headers: Headers }>({
      what: `${name}: ${method}`,
      limiter: options?.limiter ?? o.limiter,
      budgets,
      sleep: o.sleep,
      backoffMs,
      beforeAttempt: o.beforeAttempt && (() => o.beforeAttempt?.({ kind: "call", method })),
      perform: async () => {
        const res = await o.http(`${SLACK_API}/${method}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${o.token}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(params).toString(),
          signal: o.timeoutSignal(timeoutMs),
        });
        if (await isSlackRateLimited(res)) {
          await res.text().catch(() => ""); // drain so the socket is reusable
          return {
            kind: "rate_limited",
            waitMs: slackRetryAfterMs(res.headers.get("retry-after")),
          };
        }
        if (!res.ok) return httpFailure(res, `${name}: ${method} failed with HTTP `);
        // Parsing stays inside `perform`: the timeout can fire while the body streams.
        const body = (await res.json()) as Record<string, unknown>;
        if (body.ok !== true) {
          const word = String(body.error ?? res.status);
          const error = new SlackApiError(`${name}: ${method} failed: ${word}`, {
            code: typeof body.error === "string" ? body.error : undefined,
            needed: typeof body.needed === "string" ? body.needed : undefined,
          });
          if (error.code !== undefined && transientErrors.has(error.code))
            return { kind: "transient", status: res.status, error };
          throw error;
        }
        return { kind: "ok", value: { body, headers: res.headers } };
      },
      classifyError,
      onRateLimit: ({ waitMs, waits }) =>
        log("slack.rate_limited", { method, waitMs, rateLimitWaits: waits }),
      onTransient: ({ status, attempt, backoffMs, error }) => {
        if (error instanceof SlackApiError && error.code !== undefined) {
          log("slack.upstream_error", { method, code: error.code, attempt, backoffMs });
          return;
        }
        if (status !== null) {
          log("slack.upstream_5xx", { method, status, attempt, backoffMs });
          return;
        }
        log("slack.transient_network_error", {
          method,
          attempt,
          backoffMs,
          error: errorText(error),
        });
      },
    });

  const paginate = <T>(
    method: string,
    params: Readonly<Record<string, string>>,
    key: string,
    options?: CallOptions,
  ): Promise<T[]> =>
    paginateSlackCursor({
      label: `${name}: ${method}`,
      key,
      maxPages,
      fetchPage: (cursor) =>
        call(method, cursor === undefined ? params : { ...params, cursor }, options).then(
          ({ body }) => body,
        ),
      makeError: (message) => new SlackApiError(message),
    }) as Promise<T[]>;

  const download = <T>(
    url: string,
    read: (res: Response) => Promise<T>,
    options?: CallOptions,
  ): Promise<T> =>
    pacedRetry<T>({
      what: `${name}: ${downloadLabel} ${url}`,
      limiter: options?.limiter ?? o.limiter,
      budgets,
      sleep: o.sleep,
      backoffMs,
      beforeAttempt: o.beforeAttempt && (() => o.beforeAttempt?.({ kind: "download", url })),
      perform: async () => {
        const res = await o.http(url, {
          headers: { Authorization: `Bearer ${o.token}` },
          signal: o.timeoutSignal(timeoutMs),
        });
        if (res.status === 429) {
          await res.text().catch(() => "");
          return {
            kind: "rate_limited",
            waitMs: slackRetryAfterMs(res.headers.get("retry-after")),
          };
        }
        if (!res.ok) return httpFailure(res, `${name}: ${downloadLabel}${DOWNLOAD_FAILED}`);
        // ponytail: a read that throws leaves the body uncancelled until GC; cancel it if downloads start exhausting connections
        return { kind: "ok", value: await read(res) };
      },
      classifyError,
      onRateLimit: ({ waitMs, waits }) =>
        log(`${downloadEvent}_rate_limited`, { url, waitMs, rateLimitWaits: waits }),
      onTransient: ({ status, attempt, backoffMs, error }) => {
        if (status !== null) {
          log(`${downloadEvent}_upstream_5xx`, { url, status, attempt, backoffMs });
          return;
        }
        log(`${downloadEvent}_transient_network_error`, {
          url,
          attempt,
          backoffMs,
          error: errorText(error),
        });
      },
    });

  return {
    call,
    paginate,
    download,

    async fetchMessages(channel, span, options) {
      const roots = await paginate<RawMessage>(
        "conversations.history",
        {
          channel: channel.id,
          oldest: span.oldest,
          // An explicit `latest: undefined` would otherwise be sent as "undefined".
          ...(span.latest === undefined ? {} : { latest: span.latest }),
          limit: "200",
        },
        "messages",
      );
      const messages: SlackMessage[] = [];
      let dropped = 0;
      const keep = (raw: RawMessage): void => {
        const message = toMessage(raw, options);
        if (message === null) dropped++;
        else messages.push(message);
      };
      for (const raw of roots) {
        keep(raw);
        // History returns only thread ROOTS (plus broadcasts); replies live
        // behind conversations.replies, fetched per root that reports any.
        // ponytail: every threaded root's replies are refetched each run; skip unchanged threads by latest_reply if a sweep passes 500 replies calls
        if (
          typeof raw.ts === "string" &&
          typeof raw.reply_count === "number" &&
          raw.reply_count > 0
        ) {
          const replies = await paginate<RawMessage>(
            "conversations.replies",
            { channel: channel.id, ts: raw.ts, limit: "200" },
            "messages",
          );
          for (const reply of replies) {
            if (reply.ts === raw.ts) continue; // the root repeats itself here
            keep(reply);
          }
        }
      }
      log("slack.channel_fetched", { channel: channel.name, messages: messages.length, dropped });
      return { messages, dropped };
    },

    async canvasIds(channelId) {
      const { body } = await call("conversations.info", { channel: channelId });
      const properties = (body.channel as { properties?: unknown } | undefined)?.properties as
        | { tabs?: unknown }
        | undefined;
      const tabs = properties?.tabs;
      if (Array.isArray(tabs)) {
        const ids = tabs
          .filter(
            (tab): tab is { type: string; data?: { file_id?: unknown } } =>
              typeof tab === "object" &&
              tab !== null &&
              (tab as { type?: unknown }).type === "canvas",
          )
          .map((tab) => tab.data?.file_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0);
        if (ids.length > 0) return [...new Set(ids)];
      }
      // The tabs path found nothing: a canvas not (or not yet) surfaced
      // there, or `properties` omitted. files.list is channel-scoped, so
      // this stays inside the channel's own boundary.
      const files = await paginate<{ id?: unknown }>(
        "files.list",
        { channel: channelId, types: "canvas", count: "100" },
        "files",
      );
      return [
        ...new Set(files.map((f) => f.id).filter((id): id is string => typeof id === "string")),
      ];
    },

    async canvasMeta(fileId) {
      const { body } = await call("files.info", { file: fileId });
      const file = body.file as Record<string, unknown> | undefined;
      if (file === undefined) return null;
      const createdAt = typeof file.created === "number" ? file.created : undefined;
      const permalink = typeof file.permalink === "string" ? file.permalink : undefined;
      const urlPrivate = typeof file.url_private === "string" ? file.url_private : undefined;
      if (createdAt === undefined || permalink === undefined || urlPrivate === undefined) {
        log("slack.canvas_meta_incomplete", {
          id: fileId,
          hasCreated: createdAt !== undefined,
          hasPermalink: permalink !== undefined,
          hasUrlPrivate: urlPrivate !== undefined,
        });
        return null;
      }
      return {
        canvas: {
          id: fileId,
          title: typeof file.title === "string" ? file.title : "",
          createdAt,
          ...(typeof file.updated === "number" ? { updatedAt: file.updated } : {}),
          permalink,
        },
        urlPrivate,
      };
    },

    async userNames(options) {
      const users = new Map<string, string>();
      const raw = await paginate<{
        id?: unknown;
        name?: unknown;
        profile?: { display_name?: unknown; real_name?: unknown };
      }>("users.list", { limit: "200" }, "members", options);
      for (const u of raw) {
        if (typeof u.id !== "string") continue;
        users.set(
          u.id,
          cleanText(u.profile?.display_name) ||
            cleanText(u.profile?.real_name) ||
            cleanText(u.name) ||
            u.id,
        );
      }
      if (users.size === 0) {
        throw new SlackApiError(
          `${name}: users.list returned nobody — refusing to render raw ids into every digest`,
        );
      }
      return users;
    },
  };
}

/**
 * The workspace's archive base (`https://<team>.slack.com/archives`) from an
 * `auth.test` answer: the url half of every message citation. Never
 * hard-coded.
 */
export function archiveBaseUrlOf(
  authTest: { readonly body: Record<string, unknown> },
  label = "slack",
): string {
  const teamUrl = String(authTest.body.url ?? "");
  if (!teamUrl.startsWith("https://")) {
    throw new SlackApiError(
      `${label}: auth.test returned no usable workspace url (got ${JSON.stringify(authTest.body.url)})`,
    );
  }
  return `${teamUrl.replace(/\/$/, "")}/archives`;
}
