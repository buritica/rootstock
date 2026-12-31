/**
 * The shapes the Notion connector reads and returns. Notion's own JSON is
 * normalized at the client boundary (`client.ts`), so nothing past it reads
 * a raw API payload.
 */

/** A user mention inside rich text: Notion's opaque user id, never a name. */
export interface NotionMention {
  readonly type: "user";
  readonly userId: string;
}

/** Why a block, or the subtree under it, did not reach the body. */
export type NotionOmission =
  /** A block type the walker cannot read as text (an image, an embed, a type Notion added later). */
  | "unsupported"
  /** Children past the walk's depth limit. */
  | "depth"
  /** Children Notion refuses to serve to an integration (for example an AI block). */
  | "refused"
  /** Children that live in content not shared with the integration (a synced block from an unshared page). */
  | "inaccessible"
  /** A meeting's raw transcript, left unread by `transcripts: "skip"`. */
  | "transcript";

export interface NotionBlock {
  id: string;
  /** Notion's block type (`paragraph`, `heading_1`, ...). */
  type: string;
  plainText: string;
  mentions: NotionMention[];
  /** Markdown markup only: the walk depth, 1 for a top-level block. */
  depth?: number;
  /** Markdown markup only: a to-do's checkbox. */
  checked?: boolean;
  /** Markdown markup only: a code block's language. */
  language?: string;
  /** Visible omissions only: why this block stands in for content that was not read. */
  omitted?: NotionOmission;
}

export type NotionPropertyValue =
  | { type: "title"; plainText: string }
  | { type: "rich_text"; plainText: string }
  | { type: "status"; name: string | null }
  | { type: "select"; name: string | null }
  | { type: "relation"; pageIds: string[] }
  | { type: "people"; userIds: string[] }
  | { type: "date"; start: string | null; end: string | null }
  | { type: "url"; value: string | null }
  | { type: "multi_select"; names: string[] }
  // number, checkbox (true only), email, phone, created and edited time,
  // unique id, and a formula or rollup that resolves to one of those.
  | { type: "scalar"; text: string };

/** Where a page or block lives. `type` is Notion's own `parent.type`, passed through verbatim. */
export interface NotionParent {
  type?: string;
  databaseId?: string;
  dataSourceId?: string;
  pageId?: string;
  blockId?: string;
}

export interface NotionPage {
  id: string;
  url: string;
  /** Notion's `archived` / `in_trash`, folded into one. Present only when true. */
  archived?: boolean;
  /** ISO-8601. */
  lastEditedTime: string;
  properties: Record<string, NotionPropertyValue>;
  parent?: NotionParent;
}

/** One row of `POST /v1/search` over pages. */
export interface NotionSearchResultItem {
  id: string;
  lastEditedTime: string;
  parent?: NotionParent;
  archived?: boolean;
}

export interface NotionSearchPage {
  results: NotionSearchResultItem[];
  hasMore: boolean;
  nextCursor: string | null;
}

/** One row of a data source query, in creation order. */
export interface NotionQueryResultItem {
  id: string;
  lastEditedTime: string;
}

export interface NotionQueryPage {
  results: NotionQueryResultItem[];
  hasMore: boolean;
  nextCursor: string | null;
}

/** One row of a data source query sorted newest edit first, with the page it lists. */
export interface NotionEditedQueryPage {
  /** Rows Notion returned whose id or shape could not be read; counted, never guessed at. */
  malformed: number;
  results: NotionPage[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface NotionDataSourceSearchItem {
  id: string;
  title: string;
  /** The database the data source belongs to. */
  parentDatabaseId?: string;
  /** Where that database sits. Absent means unknown, never "at the root". */
  databaseParent?: NotionParent;
}

export interface NotionDataSourceSearchPage {
  results: NotionDataSourceSearchItem[];
  hasMore: boolean;
  nextCursor: string | null;
}

/**
 * The read surface an app's Notion code depends on. Every method is a read;
 * there is no write endpoint here and there must never be one. The optional
 * methods are optional so a test fake need not grow a method its code path
 * never calls; `createNotionClient` implements all of them.
 */
export interface NotionClient {
  /** A database can back several data sources; every one must be queried. */
  listDataSources(collectionId: string): Promise<string[]>;
  /** One page of a data source's rows, oldest created first (a stable order). */
  query(dataSourceId: string, cursor: string | null): Promise<NotionQueryPage>;
  fetchPage(pageId: string): Promise<NotionPage>;
  /** The page's blocks, depth first in reading order (see `NotionBlockOptions`). */
  fetchBlocks(pageId: string): Promise<NotionBlock[]>;
  /** Every page the integration can see, newest edit first. Bounded by the integration's grant. */
  searchPages?(cursor: string | null): Promise<NotionSearchPage>;
  /** Whether a data source is in Notion's trash; the only place that trash is visible. */
  describeDataSource?(dataSourceId: string): Promise<{ archived: boolean }>;
  /** A block's own parent, so a walk can climb out of a column or toggle. */
  fetchBlockParent?(blockId: string): Promise<NotionParent>;
  /** Every data source the integration can see. */
  searchDataSources?(cursor: string | null): Promise<NotionDataSourceSearchPage>;
}

/** What `createNotionClient` returns: every method, plus the edited-order query the connector lists with. */
export interface NotionHttpClient extends Required<NotionClient> {
  /** One page of a data source's rows, newest edit first, each row's page normalized. */
  queryEdited(dataSourceId: string, cursor: string | null): Promise<NotionEditedQueryPage>;
  /**
   * One page of a data source query with the app's own body (`filter`,
   * `sorts`, `page_size`), rows as Notion sent them. The cursor replaces
   * any `start_cursor` in `body`, a null one included (page one).
   */
  queryRaw(
    dataSourceId: string,
    body: Readonly<Record<string, unknown>>,
    cursor: string | null,
  ): Promise<NotionRawListing>;
  /**
   * A page object as Notion sent it (properties unnormalized). A trashed
   * page is returned too, with `in_trash` set; only a missing one is a
   * `NotionNotFoundError`.
   */
  fetchPageRaw(pageId: string): Promise<Record<string, unknown>>;
  /** One page of a block's top-level children as Notion sent them; no recursion, no rendering. */
  listChildrenRaw(blockId: string, cursor: string | null): Promise<NotionRawListing>;
  /** One page of the workspace's users (people and bots) as Notion sent them. */
  listUsers(cursor: string | null): Promise<NotionRawListing>;
}

/**
 * One page of a raw listing. `results` keeps only entries that are objects;
 * `malformed` counts the rest. A listing that says `has_more` with no
 * cursor throws rather than read as the end.
 */
export interface NotionRawListing {
  results: Record<string, unknown>[];
  malformed: number;
  hasMore: boolean;
  nextCursor: string | null;
}
