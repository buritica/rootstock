/**
 * The Notion HTTP client: every call a read, paced by the caller's bucket,
 * retried through rootstock's `pacedRetry` envelope. A 429 waits as long as
 * Notion asks (its own budget); a 5xx or a dropped connection backs off and
 * retries (it costs an attempt); any other status fails on the first try
 * with a message that says what to do about it. Retrying is safe because
 * nothing here writes: every POST is a query or a search, read-only whatever
 * body an app sends to `queryRaw`.
 *
 * `fetchBlocks` walks a page's block tree depth first, so nested text lands
 * in reading order. Child pages and databases contribute their title only
 * (their children belong to that page). The walk stops at `maxDepth`, and
 * keeps going past a subtree Notion refuses to serve (an AI block's
 * children: a 400) or one the integration cannot see (a synced block from an
 * unshared page: a 404 inside the walk). With `omissions: "visible"` each of
 * those, and every block it cannot read as text, leaves a marker in the
 * body: a silently short body reads to an extraction pass as "this page
 * mentions nobody". `"silent"` drops them, as the first version did.
 * A listing entry that is not a block (no string `id` and `type`) has
 * nothing to mark: it is skipped and counted, with blocks whose rich text
 * was malformed, on one `notion.blocks_malformed` line per page. A listing
 * whose `results` is not a list is not read as empty: it throws, so a
 * caller keeps what it last read.
 */
import {
  type Pacer,
  pacedRetry,
  type RetryBudgets,
  retryAfterMs as sharedRetryAfterMs,
} from "../../retry/index.ts";
import type { NotionMarkup } from "./render.ts";
import {
  type BlockPayload,
  blockRichText,
  blockText,
  hasMalformedText,
  isRecord,
  isUnreadableBlock,
  linkedText,
  mentionsIn,
  normalizeProperties,
  own,
  plainText,
} from "./text.ts";
import type {
  NotionBlock,
  NotionEditedQueryPage,
  NotionHttpClient,
  NotionOmission,
  NotionPage,
  NotionParent,
  NotionQueryPage,
  NotionRawListing,
  NotionSearchPage,
} from "./types.ts";

export const NOTION_API = "https://api.notion.com/v1";
/** Pinned, never "latest": the data source endpoints are version-gated. */
export const NOTION_VERSION = "2025-09-03";

/**
 * What one request may absorb: transient failures back off 2s, 4s, 8s, 16s;
 * a throttle waits at most twice (being throttled is a pacing question).
 */
export const NOTION_BUDGETS: RetryBudgets = { maxAttempts: 5, maxRateLimitWaits: 2 };

export type LogEvent = (event: string, fields: Readonly<Record<string, unknown>>) => void;

/** The marker a block that cannot be read as text leaves in a visible-omissions body. */
export function unsupportedMarker(type: string): string {
  return `_[unsupported block: ${type}]_`;
}
/** The marker a subtree the walk did not read leaves in a visible-omissions body. */
export const NESTED_OMITTED_MARKER = "_[nested content omitted]_";
/** The marker `transcripts: "skip"` leaves for a meeting's raw transcript, so it never reads as cut-off notes. */
export const TRANSCRIPT_OMITTED_MARKER = "_[meeting transcript not read]_";

export interface NotionBlockOptions {
  /** How deep the walk reads before it stops and says so. Default 4. */
  readonly maxDepth?: number;
  /** `"markdown"` records depth, checkbox and code language on blocks for `bodyOf`'s markup. Default `"plain"`. */
  readonly markup?: NotionMarkup;
  /** `"visible"` leaves a marker for every omission; `"silent"` drops it. Default `"visible"`. */
  readonly omissions?: "visible" | "silent";
  /**
   * Notion AI meeting notes keep the raw transcript in its own container
   * beside the notes. `"skip"` leaves that container unread (no request, no
   * `Transcript` heading; a visible-omissions body gets one
   * `TRANSCRIPT_OMITTED_MARKER` line, reason `"transcript"`) and keeps the notes. Default `"read"`. Only a container
   * the `transcription` block names can be skipped: without that id it is
   * read, unlabelled, and `notion.transcription_unlabelled` is logged.
   */
  readonly transcripts?: "read" | "skip";
}

/** Operator-facing wording an app may replace with its own (its vault path, its integration's name). */
export interface NotionWording {
  /** Per failing status, what to do about it. */
  readonly httpHints?: Readonly<Partial<Record<401 | 403 | 404, string>>>;
  /** Added to the `notion.rate_limited` log line. */
  readonly rateLimitHint?: string;
  /** The `reason` on the `notion.blocks_inaccessible` log line. */
  readonly inaccessibleReason?: string;
}

export interface NotionClientOptions {
  readonly token: string;
  /** The HTTP call, once per attempt; pass a wrapper that reads the global lazily if tests swap it. */
  readonly http: (url: string, init: RequestInit) => Promise<Response>;
  /** A signal that aborts after `ms` (the platform's timeout signal). */
  readonly timeoutSignal: (ms: number) => RequestInit["signal"];
  /** The bucket every attempt spends from, including block pagination and recursion. */
  readonly limiter: Pacer;
  readonly sleep: (ms: number) => Promise<void>;
  /** Epoch ms; stands in for a page's `last_edited_time` when Notion sends none. */
  readonly nowMs: () => number;
  readonly log?: LogEvent;
  /** Names the client in halting messages (`<name>: GET /pages/...`). Default `"notion"`. */
  readonly name?: string;
  readonly budgets?: RetryBudgets;
  /** Ceiling on one call: a socket that accepts and never answers would otherwise hang the run. Default 30s. */
  readonly timeoutMs?: number;
  /** Retry-After default and cap, in ms. Default 1s and 30s. */
  readonly retryAfter?: { readonly defaultMs: number; readonly capMs: number };
  /** The transient backoff curve. Default 2^attempt seconds. */
  readonly backoffMs?: (attempt: number) => number;
  readonly blocks?: NotionBlockOptions;
  readonly wording?: NotionWording;
}

/** Thrown for a 404: Notion's answer that the object is gone or not shared, as opposed to a failure to ask. */
export class NotionNotFoundError extends Error {
  constructor(what: string) {
    super(`notion: ${what} does not exist, or is no longer shared with this integration`);
    this.name = "NotionNotFoundError";
  }
}

const DEFAULT_HINTS: Record<401 | 403 | 404, string> = {
  401: "token invalid or expired",
  403: "integration not shared with this database — share it in Notion's connections (page ⋯ menu → Connections → add the integration)",
  404: "not found — wrong id, or the integration cannot see it (sharing is per-page in Notion)",
};

/**
 * True for the 400 Notion returns when a block type refuses its children to
 * integration bots ("Block type ai_block is not supported via the API for
 * your bot type"). Matched on the message: the error code is the generic
 * `validation_error`.
 */
export function isUnsupportedBlockError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes("400") &&
    /not supported via the API/i.test(err.message)
  );
}

/**
 * True for the 404 Notion returns when a nested block's children live in
 * content not shared with the integration. At the page level a 404 is a
 * configuration error and still throws; inside a walk it is one subtree.
 */
export function isInaccessibleBlockError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes("404") &&
    /shared with your integration|object_not_found|Could not find block/i.test(err.message)
  );
}

type RawParent = {
  type?: string;
  database_id?: string;
  data_source_id?: string;
  page_id?: string;
  block_id?: string;
};

function parentOf(raw: RawParent | undefined): NotionParent {
  return {
    // Notion's own `parent.type`, verbatim: "which ids are present" is the
    // inference that breaks silently when Notion reshapes a parent.
    type: raw?.type,
    databaseId: raw?.database_id,
    dataSourceId: raw?.data_source_id,
    pageId: raw?.page_id,
    blockId: raw?.block_id,
  };
}

type RawPage = {
  id?: string;
  url?: string;
  last_edited_time?: string;
  archived?: boolean;
  in_trash?: boolean;
  properties?: Record<string, unknown>;
  parent?: RawParent;
};

function pageOf(page: RawPage & { id: string }, lastEditedTime: string): NotionPage {
  return {
    id: page.id,
    url: page.url ?? `https://www.notion.so/${page.id.replace(/-/g, "")}`,
    lastEditedTime,
    // Either flag means gone: `archived` is the old spelling, `in_trash` the
    // current one. Set only when true; absent reads as live.
    ...(page.archived === true || page.in_trash === true ? { archived: true } : {}),
    properties: normalizeProperties(page.properties),
    parent: parentOf(page.parent),
  };
}

/**
 * A listing's `results`: absent is no entries; anything but a list throws
 * rather than read as empty, so a broken response never replaces a page's
 * body or moves a watermark past rows it never listed.
 */
function listOf(results: unknown, path: string): unknown[] {
  if (results === undefined) return [];
  if (!Array.isArray(results)) {
    throw new Error(`notion: ${path} returned a results that is not a list`);
  }
  return results;
}

/**
 * An id as one path segment, encoded: a raw method takes the app's id as
 * given, and an id with `/` or `?` in it must not reach another endpoint.
 * `.` and `..` stay dot-segments after encoding, which the URL parser
 * resolves, so they are refused like an empty id.
 */
function idSegment(id: string): string {
  if (!id || id === "." || id === "..") {
    throw new Error(`notion: the id ${JSON.stringify(id)} names no object`);
  }
  return encodeURIComponent(id);
}

/**
 * A listing as Notion sent it: entries that are not objects are dropped and
 * counted, and `results` that is not a list throws (see `listOf`). A
 * `has_more` with no usable cursor throws too: reading it as the end would
 * pass a truncated listing off as a complete one, and asking again with no
 * cursor would loop on page one. `has_more: false` ends the listing even
 * when Notion leaves a cursor beside it.
 */
function rawListing(
  page: { results?: unknown; has_more?: boolean; next_cursor?: string | null },
  where: { name: string; path: string; cursor: string | null },
): NotionRawListing {
  const listed = listOf(page.results, where.path);
  const results = listed.filter(isRecord);
  const hasMore = page.has_more === true;
  // Past the end there is no next page, whatever cursor Notion left beside it.
  const nextCursor =
    hasMore && typeof page.next_cursor === "string" && page.next_cursor ? page.next_cursor : null;
  if (hasMore && nextCursor === null) {
    throw new Error(
      `${where.name}: ${where.path} said has_more with no next_cursor (asked with cursor ${where.cursor ?? "none"})`,
    );
  }
  return { results, malformed: listed.length - results.length, hasMore, nextCursor };
}

/** A `/search` data source row, as `searchDataSources` reads it. */
interface RawDataSource {
  id?: string;
  title?: { plain_text?: string }[];
  parent?: { database_id?: string };
  database_parent?: { type?: string; page_id?: string; block_id?: string };
}

/** A block entry from a children listing, as `fetchBlocks` reads it. */
type ListedBlock = { id: string; type: string; has_children?: boolean } & Record<string, unknown>;

/**
 * The entry as a block, or undefined when it is not one: not an object, or
 * no non-empty string `id` and `type`. One malformed entry is skipped, never
 * fails the page's read. Read the payload with `own(block, block.type)`, so
 * a type named like a prototype key (`toString`) never reads an inherited
 * function.
 */
function listedBlock(raw: unknown): ListedBlock | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, type } = raw;
  if (typeof id !== "string" || typeof type !== "string" || !id || !type) return undefined;
  return raw as ListedBlock;
}

export function createNotionClient(o: NotionClientOptions): NotionHttpClient {
  const name = o.name ?? "notion";
  const budgets = o.budgets ?? NOTION_BUDGETS;
  const timeoutMs = o.timeoutMs ?? 30_000;
  const retryAfter = o.retryAfter ?? { defaultMs: 1_000, capMs: 30_000 };
  const backoffMs = o.backoffMs ?? ((attempt: number) => 2 ** attempt * 1000);
  const hints = { ...DEFAULT_HINTS, ...o.wording?.httpHints };
  const maxDepth = o.blocks?.maxDepth ?? 4;
  const markdown = o.blocks?.markup === "markdown";
  const visible = (o.blocks?.omissions ?? "visible") === "visible";
  const skipTranscripts = o.blocks?.transcripts === "skip";
  const log: LogEvent = o.log ?? (() => {});

  function hintFor(status: number, own: { notFound?: string; forbidden?: string }): string {
    if (status === 404) return own.notFound ?? hints[404];
    if (status === 403) return own.forbidden ?? hints[403];
    if (status === 401) return hints[401];
    return "unexpected status — the body excerpt below is Notion's own explanation";
  }

  async function request<T>(
    path: string,
    init: RequestInit = {},
    opts: { notFound?: string; forbidden?: string } = {},
  ): Promise<T> {
    const method = init.method ?? "GET";
    const failure = (status: number, statusText: string, body: string): Error => {
      const message = `notion ${method} ${path} failed: ${status} ${statusText} — ${hintFor(status, opts)}. Notion said: ${body.slice(0, 400)}`;
      // A 404 is an answer, not a malfunction: a caller that archives on
      // "gone" must be able to tell it from every other failure.
      if (status === 404) {
        const notFound = new NotionNotFoundError(path);
        notFound.message = message;
        return notFound;
      }
      return new Error(message);
    };
    return pacedRetry<T>({
      what: `${name}: ${method} ${path}`,
      limiter: o.limiter,
      budgets,
      sleep: o.sleep,
      backoffMs,
      perform: async () => {
        const response = await o.http(`${NOTION_API}${path}`, {
          ...init,
          headers: {
            Authorization: `Bearer ${o.token}`,
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
            ...init.headers,
          },
          signal: o.timeoutSignal(timeoutMs),
        });
        if (response.status === 429) {
          const waitMs = sharedRetryAfterMs(response.headers.get("retry-after"), retryAfter);
          await response.text().catch(() => ""); // drain so the socket is reusable
          return { kind: "rate_limited", waitMs };
        }
        if (response.status >= 500) {
          // Read now: the body is a one-shot stream and the last attempt's error carries it.
          const body = await response.text().catch(() => "(unreadable body)");
          return {
            kind: "transient",
            status: response.status,
            error: failure(response.status, response.statusText, body),
          };
        }
        if (!response.ok) {
          // Returned, not thrown: a thrown error goes to `classifyError`,
          // which would retry a wrong id four more times.
          const body = await response.text().catch(() => "");
          return { kind: "fatal", error: failure(response.status, response.statusText, body) };
        }
        // Parsed inside `perform`: a connection that drops mid-body is a blip too.
        return { kind: "ok", value: (await response.json()) as T };
      },
      // A thrown fetch (network, timeout, a body cut mid-stream) has no
      // status and may never have reached Notion: transient, and named.
      classifyError: (err) => ({
        kind: "transient",
        error: new Error(
          `notion ${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        ),
      }),
      onRateLimit: ({ waitMs, waits }) =>
        log("notion.rate_limited", {
          path,
          waitMs,
          waits,
          of: budgets.maxRateLimitWaits,
          ...(o.wording?.rateLimitHint ? { hint: o.wording.rateLimitHint } : {}),
        }),
      onTransient: ({ status, attempt, backoffMs: waitMs, error }) =>
        log("notion.transient", {
          path,
          status,
          attempt,
          of: budgets.maxAttempts,
          backoffMs: waitMs,
          reason: error instanceof Error ? error.message.slice(0, 200) : null,
        }),
    });
  }

  type Listing<T> = { results?: T[]; has_more?: boolean; next_cursor?: string | null };
  const startCursor = (cursor: string | null) => (cursor ? { start_cursor: cursor } : {});
  /** A raw listing, with the entries it dropped logged once per page. */
  const listing = (page: Listing<unknown>, path: string, cursor: string | null) => {
    const read = rawListing(page, { name, path, cursor });
    if (read.malformed > 0) {
      log("notion.raw_malformed", { path, cursor, droppedEntries: read.malformed });
    }
    return read;
  };
  /** `startCursor` for a GET listing: the query string of one page of 100. */
  const pageQuery = (cursor: string | null) =>
    `?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`;

  return {
    async listDataSources(collectionId) {
      const database = await request<{ data_sources?: { id?: string }[] }>(
        `/databases/${collectionId}`,
      );
      // Zero data sources is reported, not thrown: it is almost always a
      // sharing gap on one collection, and the caller decides.
      return (database.data_sources ?? [])
        .map((source) => source.id)
        .filter((id): id is string => typeof id === "string");
    },

    async query(dataSourceId, cursor): Promise<NotionQueryPage> {
      const page = await request<Listing<{ id?: string; last_edited_time?: string }>>(
        `/data_sources/${dataSourceId}/query`,
        {
          method: "POST",
          // Sorted on an immutable timestamp, so the order is the same run to
          // run and a caller may resume by position.
          body: JSON.stringify({
            sorts: [{ timestamp: "created_time", direction: "ascending" }],
            ...startCursor(cursor),
          }),
        },
      );
      return {
        results: (page.results ?? [])
          .filter(
            (row): row is { id: string; last_edited_time: string } =>
              typeof row.id === "string" && typeof row.last_edited_time === "string",
          )
          .map((row) => ({ id: row.id, lastEditedTime: row.last_edited_time })),
        hasMore: page.has_more === true,
        nextCursor: page.next_cursor ?? null,
      };
    },

    async queryEdited(dataSourceId, cursor): Promise<NotionEditedQueryPage> {
      const page = await request<Listing<unknown>>(`/data_sources/${dataSourceId}/query`, {
        method: "POST",
        body: JSON.stringify({
          sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
          page_size: 100,
          ...startCursor(cursor),
        }),
      });
      let malformed = 0;
      const results: NotionPage[] = [];
      for (const raw of listOf(page.results, `/data_sources/${dataSourceId}/query`)) {
        const row = raw as RawPage | null;
        if (!isRecord(row) || typeof row.id !== "string") {
          malformed += 1;
          continue;
        }
        // An empty edit time is an undated row; the listing pins it, never guesses.
        const edited = typeof row.last_edited_time === "string" ? row.last_edited_time : "";
        results.push(pageOf(row as RawPage & { id: string }, edited));
      }
      return {
        malformed,
        results,
        hasMore: page.has_more === true,
        nextCursor: page.next_cursor ?? null,
      };
    },

    async describeDataSource(dataSourceId) {
      // The trash flag lives on the data source, not the database: a deleted
      // database still answers `in_trash: false` while this answers true.
      const source = await request<{ archived?: boolean; in_trash?: boolean }>(
        `/data_sources/${dataSourceId}`,
      );
      return { archived: source.archived === true || source.in_trash === true };
    },

    async searchDataSources(cursor) {
      const page = await request<Listing<unknown>>("/search", {
        method: "POST",
        body: JSON.stringify({
          filter: { property: "object", value: "data_source" },
          page_size: 100,
          ...startCursor(cursor),
        }),
      });
      const listed = listOf(page.results, "/search");
      const rows = listed.filter(
        (row): row is RawDataSource & { id: string } => isRecord(row) && typeof row.id === "string",
      );
      if (rows.length < listed.length) {
        log("notion.data_sources_malformed", { droppedRows: listed.length - rows.length });
      }
      return {
        results: rows.map((row) => ({
          id: row.id,
          title: plainText(row.title),
          parentDatabaseId: row.parent?.database_id,
          databaseParent: row.database_parent?.type
            ? {
                type: row.database_parent.type,
                pageId: row.database_parent.page_id,
                blockId: row.database_parent.block_id,
              }
            : undefined,
        })),
        hasMore: page.has_more === true,
        nextCursor: page.next_cursor ?? null,
      };
    },

    async searchPages(cursor): Promise<NotionSearchPage> {
      // Newest edit first (Notion's only sort here). What it returns is the
      // integration's grant, not the workspace: an unshared page is simply
      // absent, with no error.
      const page = await request<Listing<RawPage>>("/search", {
        method: "POST",
        body: JSON.stringify({
          filter: { property: "object", value: "page" },
          sort: { direction: "descending", timestamp: "last_edited_time" },
          page_size: 100,
          ...startCursor(cursor),
        }),
      });
      return {
        results: (page.results ?? [])
          .filter(
            (row): row is RawPage & { id: string; last_edited_time: string } =>
              typeof row.id === "string" && typeof row.last_edited_time === "string",
          )
          .map((row) => ({
            id: row.id,
            lastEditedTime: row.last_edited_time,
            // Either flag means gone: a reader that knows one spelling keeps a trashed page forever.
            archived: row.archived === true || row.in_trash === true,
            parent: parentOf(row.parent),
          })),
        hasMore: page.has_more === true,
        nextCursor: page.next_cursor ?? null,
      };
    },

    async fetchPage(pageId): Promise<NotionPage> {
      const page = await request<RawPage & { id: string }>(
        `/pages/${pageId}`,
        {},
        {
          notFound: `page ${pageId} was listed by the query but cannot be fetched — almost always a page trashed in Notion between the listing and this read; it will stop being listed shortly, so re-running is the fix`,
        },
      );
      return pageOf(
        { ...page, url: page.url ?? `https://www.notion.so/${pageId.replace(/-/g, "")}` },
        page.last_edited_time ?? new Date(o.nowMs()).toISOString(),
      );
    },

    async queryRaw(dataSourceId, body, cursor): Promise<NotionRawListing> {
      const path = `/data_sources/${idSegment(dataSourceId)}/query`;
      const page = await request<Listing<unknown>>(path, {
        method: "POST",
        // The app's own filter and sorts, sent as given; only the cursor is
        // ours, so a `start_cursor` left in the body never survives a null one.
        body: JSON.stringify({
          ...Object.fromEntries(Object.entries(body).filter(([k]) => k !== "start_cursor")),
          ...startCursor(cursor),
        }),
      });
      return listing(page, path, cursor);
    },

    async fetchPageRaw(pageId) {
      const path = `/pages/${idSegment(pageId)}`;
      // The default 404 hint fits: an app's id may be wrong or name no page.
      // A trashed page is not a 404; it comes back as sent, with `in_trash`.
      const page = await request<unknown>(path);
      if (!isRecord(page)) throw new Error(`notion: ${path} returned a page that is not an object`);
      return page;
    },

    async listChildrenRaw(blockId, cursor): Promise<NotionRawListing> {
      const path = `/blocks/${idSegment(blockId)}/children`;
      const page = await request<Listing<unknown>>(`${path}${pageQuery(cursor)}`);
      return listing(page, path, cursor);
    },

    async listUsers(cursor): Promise<NotionRawListing> {
      const page = await request<Listing<unknown>>(
        `/users${pageQuery(cursor)}`,
        {},
        {
          forbidden:
            'the integration lacks the "Read user information" capability — turn it on in the integration\'s Capabilities settings',
        },
      );
      return listing(page, "/users", cursor);
    },

    async fetchBlockParent(blockId) {
      const block = await request<{ parent?: RawParent }>(`/blocks/${blockId}`);
      return {
        type: block.parent?.type,
        databaseId: block.parent?.database_id,
        pageId: block.parent?.page_id,
        blockId: block.parent?.block_id,
      };
    },

    async fetchBlocks(pageId): Promise<NotionBlock[]> {
      const blocks: NotionBlock[] = [];
      let truncated = 0;
      let malformed = 0;
      let lossy = 0;
      let unsupported = 0;
      let inaccessible = 0;
      // Notion AI meeting notes: a `transcription` block names its notes and
      // transcript containers by id, and each container is an empty
      // paragraph. Without a label the transcript runs on from the last
      // summary heading and is windowed as part of it. Filled when the
      // transcription block is seen, always before its children are walked.
      const containerHeading = new Map<string, string>();
      const omitted = (id: string, reason: NotionOmission) => {
        if (visible) {
          blocks.push({
            id: `${id}:omitted`,
            type: "omission",
            plainText: reason === "transcript" ? TRANSCRIPT_OMITTED_MARKER : NESTED_OMITTED_MARKER,
            mentions: [],
            omitted: reason,
          });
        }
      };

      const walk = async (parentId: string, depth: number): Promise<void> => {
        let cursor: string | null = null;
        for (;;) {
          const response: Listing<unknown> = await request(
            `/blocks/${parentId}/children${pageQuery(cursor)}`,
          );
          for (const raw of listOf(response.results, `/blocks/${parentId}/children`)) {
            const block = listedBlock(raw);
            if (!block) {
              malformed += 1;
              continue;
            }
            const ownPayload = own(block, block.type);
            const payload = isRecord(ownPayload) ? (ownPayload as BlockPayload) : undefined;
            if (
              (ownPayload !== undefined && !payload) ||
              (payload && hasMalformedText(block.type, payload))
            ) {
              lossy += 1;
            }
            if (block.type === "transcription") {
              const children = (payload as { children?: unknown } | undefined)?.children;
              const ids = isRecord(children) ? children : {};
              const notes = typeof ids.notes_block_id === "string" ? ids.notes_block_id : "";
              const transcript =
                typeof ids.transcript_block_id === "string" ? ids.transcript_block_id : "";
              if (notes) containerHeading.set(notes, "Notes");
              if (transcript) {
                containerHeading.set(transcript, "Transcript");
              } else {
                log("notion.transcription_unlabelled", { page: pageId, block: block.id });
              }
            }
            const label = containerHeading.get(block.id);
            if (label === "Transcript" && skipTranscripts) {
              omitted(block.id, "transcript");
              continue;
            }
            if (label) {
              blocks.push({
                id: `${block.id}:heading`,
                type: "heading_2",
                plainText: label,
                mentions: [],
              });
            }
            const text = blockText(block.type, payload);
            const unreadable = visible && isUnreadableBlock(block.type, text);
            const caption = unreadable ? linkedText(payload?.caption).trim() : "";
            const out: NotionBlock = {
              id: block.id,
              type: block.type,
              plainText: unreadable
                ? `${unsupportedMarker(block.type)}${caption ? ` ${caption}` : ""}`
                : text,
              mentions: mentionsIn(blockRichText(block.type, payload)),
            };
            if (markdown) {
              out.depth = depth;
              if (block.type === "to_do") out.checked = payload?.checked === true;
              if (block.type === "code" && typeof payload?.language === "string")
                out.language = payload.language;
            }
            if (unreadable) out.omitted = "unsupported";
            blocks.push(out);
            if (block.has_children !== true) continue;
            // A child page's children belong to that page, its own record.
            if (block.type === "child_page" || block.type === "child_database") continue;
            if (depth >= maxDepth) {
              truncated += 1;
              omitted(block.id, "depth");
              continue;
            }
            try {
              await walk(block.id, depth + 1);
            } catch (err) {
              if (isUnsupportedBlockError(err)) {
                unsupported += 1;
                omitted(block.id, "refused");
                continue;
              }
              if (isInaccessibleBlockError(err)) {
                inaccessible += 1;
                omitted(block.id, "inaccessible");
                continue;
              }
              throw err;
            }
          }
          if (response.has_more !== true || !response.next_cursor) break;
          cursor = response.next_cursor;
        }
      };

      await walk(pageId, 1);
      // One line per page, not per subtree: the signal is "this page is deeper than we read".
      if (truncated > 0) {
        log("notion.blocks_truncated", {
          page: pageId,
          depth: maxDepth,
          droppedSubtrees: truncated,
        });
      }
      if (malformed > 0 || lossy > 0) {
        log("notion.blocks_malformed", {
          page: pageId,
          droppedEntries: malformed,
          lossyBlocks: lossy,
          reason:
            "entries with no string id and type were skipped; blocks with a non-object payload or malformed rich text kept what could be read",
        });
      }
      if (unsupported > 0) {
        log("notion.blocks_unsupported", {
          page: pageId,
          droppedSubtrees: unsupported,
          reason: "Notion refuses these block types' children to integration bots (e.g. ai_block)",
        });
      }
      if (inaccessible > 0) {
        log("notion.blocks_inaccessible", {
          page: pageId,
          droppedSubtrees: inaccessible,
          reason:
            o.wording?.inaccessibleReason ??
            "nested content whose source is not shared with the integration (e.g. a synced block from an unshared page)",
        });
      }
      return blocks;
    },
  };
}
