/**
 * `@buritica/rootstock/source/drive`: the Google Drive connector on the
 * source contract. The client (listing, changes feed, metadata, Docs
 * headings, content with PDF and OOXML extraction and model reads of scans
 * and figures), the folder walk, section and page anchors for parts, the
 * model readers, and `driveConnector` (folders as a `Connector`). Every
 * call is a read. PDF and OOXML extraction is injected (pass
 * `office-extract`'s functions), so this subpath loads no parser itself.
 */
export {
  anchoredPartUrls,
  DOC_HEADINGS_FIELDS,
  type DocHeading,
  type DocsTab,
  GOOGLE_DOC_MIME,
  headingsOfDocument,
  partPageRanges,
  partStarts,
} from "./anchors.ts";
export {
  createDriveClient,
  DOCS_DOCUMENTS_URL,
  DRIVE_BUDGETS,
  DRIVE_CHANGES_URL,
  DRIVE_FETCH_TIMEOUT_MS,
  DRIVE_FILES_URL,
  DRIVE_LIMITS,
  DRIVE_REQUESTS_PER_SECOND,
  type DriveClientOptions,
  type DriveHttpClient,
  type DriveLog,
  type OfficeExtraction,
} from "./client.ts";
export {
  type DriveConnectorOptions,
  type DriveRecordMeta,
  type DriveStamp,
  type DriveStampStore,
  driveConnector,
} from "./connector.ts";
export {
  driveRetryAfterMs,
  errorStatus,
  isCredentialsError,
  isInsufficientScopeError,
  isPermanentExtractFailure,
  isRateLimitReason,
  retryAfterHeader,
} from "./errors.ts";
export {
  isModelRateLimit,
  MODEL_RATE_LIMIT_WAIT_MS,
  MODEL_READ_BUDGETS,
  type PacedModelClientOptions,
  pacedModelClient,
} from "./paced-model.ts";
export {
  FIGURE_KINDS,
  fetchModelClient,
  IMAGE_PROMPT,
  IMAGE_READ_MIMES,
  isModelNotFound,
  isModelReadLimit,
  MAX_IMAGE_BYTES,
  MAX_SCAN_PDF_BYTES,
  type ModelClient,
  type ModelReader,
  ModelReadLimitError,
  parseImageReading,
  readWithVertex,
  SCAN_PROMPT,
  type VertexReadOptions,
  vertexModelUrl,
  vertexReader,
} from "./read.ts";
export {
  DriveHttpError,
  type DriveRequest,
  type DriveTransport,
  type FetchTransportOptions,
  fetchTransport,
} from "./transport.ts";
export type {
  DriveChange,
  DriveChangePage,
  DriveFile,
  DriveFileMetadata,
  DriveFolderLister,
  DriveFolderMetadata,
  DriveFolderPage,
  DriveListRoot,
  PageStarts,
} from "./types.ts";
export {
  assertDriveFolderId,
  FOLDER_MIME,
  fileExtension,
  isDriveFileId,
  MAX_FOLDER_DEPTH,
  normalizeDriveUrl,
  WALK_CONCURRENCY,
  type WalkOptions,
  walkDriveFolders,
} from "./walk.ts";
