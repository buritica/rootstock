/**
 * `@buritica/rootstock/source/notion`: the Notion connector on the source
 * contract. The client and its block walk, the renderer and property
 * readers, and `notionConnector` (one data source as a `Connector`). Every
 * call is a read.
 */
export {
  createNotionClient,
  isInaccessibleBlockError,
  isUnsupportedBlockError,
  type LogEvent,
  NESTED_OMITTED_MARKER,
  NOTION_API,
  NOTION_BUDGETS,
  NOTION_VERSION,
  type NotionBlockOptions,
  type NotionClientOptions,
  NotionNotFoundError,
  type NotionWording,
  TRANSCRIPT_OMITTED_MARKER,
  unsupportedMarker,
} from "./client.ts";
export {
  type NotionConnectorOptions,
  type NotionRecordMeta,
  NotionTrashedError,
  notionConnector,
} from "./connector.ts";
export {
  aiSummaryOf,
  bodyOf,
  bodyWithAnchors,
  dateOf,
  type HeadingAnchor,
  type NotionMarkup,
  propertiesBody,
  sourceStatusOf,
  titleOf,
} from "./render.ts";
export {
  blockText,
  isUnreadableBlock,
  linkedText,
  mentionsIn,
  normalizeProperties,
  normalizeProperty,
  plainText,
  type RichTextItem,
} from "./text.ts";
export type {
  NotionBlock,
  NotionClient,
  NotionDataSourceSearchItem,
  NotionDataSourceSearchPage,
  NotionEditedQueryPage,
  NotionHttpClient,
  NotionMention,
  NotionOmission,
  NotionPage,
  NotionParent,
  NotionPropertyValue,
  NotionQueryPage,
  NotionQueryResultItem,
  NotionRawListing,
  NotionSearchPage,
  NotionSearchResultItem,
} from "./types.ts";
