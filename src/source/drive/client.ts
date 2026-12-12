/**
 * The Drive v3 client: listing, the changes feed, metadata by id, Docs
 * headings, and content (Google-native export, plain text, PDF and OOXML
 * extraction, and model reads of scans and figures). Every call is a read.
 *
 * PACED AND RETRYING. Every request, listing and content alike, spends a
 * token from the caller's one bucket and runs through rootstock's
 * `pacedRetry`. A 429, or a 403 that names a rate-limit reason, waits
 * (`Retry-After`, else 5s, capped at 60s) and spends the throttle budget; a
 * 5xx, a timeout or a dropped connection backs off and spends an attempt; a
 * 403 refusal, an ADC failure and every other status fail on the first try.
 *
 * NEVER A SILENT PARTIAL LISTING. A folder's pagination throws past its page
 * ceiling or on a repeated page token, and the walk throws past its depth
 * cap, because the caller reads a complete-looking listing as permission to
 * archive what it did not see.
 *
 * NEVER A SILENTLY TRUNCATED BODY. Text over `maxContentChars` is refused:
 * a Google-native export over it throws (rare enough to deserve a human
 * look); an uploaded file over it, or over its byte ceiling, answers null
 * and is marked unreadable (it is a data table, and it will be over the cap
 * every run).
 *
 * `getContent` answers null for "no text for this file" (an unsupported
 * type, a parse failure, an empty extraction): the caller keeps the file
 * bodyless. `scanUnreadable(file)` then says, once, whether a retry of the
 * same bytes could change that, so the caller can stop paying for it, and
 * `scanTextless(file)` whether it was a PDF with no text layer and no model
 * reader for it (the same answer until the client's configuration changes).
 */
import { type Pacer, pacedRetry, type RetryBudgets } from "../../retry/index.ts";
import {
  DOC_HEADINGS_FIELDS,
  type DocHeading,
  type DocsTab,
  headingsOfDocument,
} from "./anchors.ts";
import {
  driveRetryAfterMs,
  errorStatus,
  isCredentialsError,
  isInsufficientScopeError,
  isPermanentExtractFailure,
  isRateLimitReason,
  retryAfterHeader,
} from "./errors.ts";
import {
  FIGURE_KINDS,
  IMAGE_READ_MIMES,
  isModelReadLimit,
  MAX_IMAGE_BYTES,
  MAX_SCAN_PDF_BYTES,
  type ModelReader,
  parseImageReading,
} from "./read.ts";
import type { DriveRequest, DriveTransport } from "./transport.ts";
import type {
  DriveChangePage,
  DriveFile,
  DriveFileMetadata,
  DriveFolderMetadata,
  DriveFolderPage,
  DriveListRoot,
  PageStarts,
} from "./types.ts";
import { assertDriveFolderId, FOLDER_MIME, normalizeDriveUrl, walkDriveFolders } from "./walk.ts";

export const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
export const DRIVE_CHANGES_URL = "https://www.googleapis.com/drive/v3/changes";
export const DOCS_DOCUMENTS_URL = "https://docs.googleapis.com/v1/documents";

/** What a listing asks for per file. */
const FIELDS = "id,name,webViewLink,modifiedTime,owners(emailAddress),mimeType,size,md5Checksum";
/** What a changes page asks for: enough to decide a file's fate without a second round trip. */
const CHANGES_FIELDS =
  "nextPageToken,newStartPageToken,changes(fileId,removed,changeType,time,file(name,mimeType,modifiedTime,parents,trashed,owners(emailAddress)))";
/** Drive's page size cap. */
const PAGE_SIZE = 1000;

/** Requests per second a client paces itself to by default (one bucket for the whole run). */
export const DRIVE_REQUESTS_PER_SECOND = 4;
/** A throttle is a slow day, not a broken one, so its budget is the larger. */
export const DRIVE_BUDGETS: RetryBudgets = { maxAttempts: 5, maxRateLimitWaits: 20 };
export const DRIVE_FETCH_TIMEOUT_MS = 30_000;

/** The defaults for `DriveClientOptions.limits`. */
export const DRIVE_LIMITS = {
  /** Pages one folder's listing may take (a million children) before it throws. */
  maxPages: 1_000,
  /** Characters one file's text may have. Over it nothing is stored. */
  maxContentChars: 5_000_000,
  /** Bytes of a PDF or OOXML file downloaded to extract. */
  maxOfficeBytes: 50_000_000,
  /** Unpacked bytes read out of one OOXML zip (a zip bomb is small on the wire). */
  maxUnpackedBytes: 200_000_000,
  /** Bytes of a text-less PDF sent to the model reader. */
  maxScanPdfBytes: MAX_SCAN_PDF_BYTES,
  /** Bytes of an image sent to the model reader. */
  maxImageBytes: MAX_IMAGE_BYTES,
} as const;

const PDF_MIME = "application/pdf";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/**
 * PDF and OOXML extraction, injected so this subpath loads no parser: pass
 * `isOfficeExtractMime` and `extractOfficeTextWithPages` from
 * `@buritica/rootstock/office-extract`. `starts[i]` is page or slide i+1's
 * offset into `text`. Throws on a file it cannot parse.
 */
export interface OfficeExtraction {
  readonly isOfficeMime: (mimeType: string) => boolean;
  readonly extract: (
    mimeType: string,
    bytes: Uint8Array,
    o: { maxUnpackedBytes: number },
  ) => Promise<{ text: string; starts: number[] }>;
}

/** Google-native types export as text; PDF and OOXML take the office path. */
const EXPORT_MIME: Record<string, string> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.presentation": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
};

/** Types whose bytes are their text: downloaded with `alt=media`, not exported. */
function isPlainTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml"
  );
}

/** The two log calls the client makes. An app's structured logger usually fits as is. */
export interface DriveLog {
  log(event: string, fields: Record<string, unknown>): void;
  logError(event: string, err: unknown, fields: Record<string, unknown>): void;
}

export interface DriveClientOptions {
  readonly transport: DriveTransport;
  /** The bucket every attempt spends from, listing and content alike. */
  readonly limiter: Pacer;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log?: DriveLog;
  /** Names the client in error messages (`<name>: files.list ...`). Default `"drive"`. */
  readonly name?: string;
  readonly budgets?: RetryBudgets;
  /** The transient backoff curve. Default 2^attempt seconds. */
  readonly backoffMs?: (attempt: number) => number;
  readonly timeoutMs?: number;
  /** Hooks on the retry envelope (an interrupt check, a run-wide throttle breaker). */
  readonly hooks?: {
    /** Before each attempt's token; may throw to abandon the request. */
    readonly beforeAttempt?: (label: string) => void;
    readonly onSuccess?: () => void;
    /** A request exhausted its throttle budget; may throw its own error instead of the envelope's. */
    readonly onRateLimitExhausted?: (label: string, waits: number) => void;
  };
  /** Errors `getHeadings` must rethrow rather than degrade to "no headings" (an interrupt). Default none. */
  readonly stopsRun?: (err: unknown) => boolean;
  /** Folder ids never walked. Default empty: an exclusion that arrived by accident would archive. */
  readonly exclude?: ReadonlySet<string>;
  readonly skipFolderNames?: ReadonlySet<string>;
  readonly skipFileExtensions?: ReadonlySet<string>;
  /** PDF and OOXML extraction. Absent: those files answer null like any unsupported type. */
  readonly office?: OfficeExtraction;
  /** Reads a text-less PDF and describes a figure. Absent: scans stay bodyless and images are never downloaded. */
  readonly read?: ModelReader;
  readonly images?: {
    readonly mimes?: ReadonlySet<string>;
    readonly kinds?: ReadonlySet<string>;
  };
  readonly limits?: Partial<{ -readonly [K in keyof typeof DRIVE_LIMITS]: number }>;
}

export interface DriveHttpClient {
  /** Every file under the root (folders excluded, `path` set), walked through the client's exclusions. */
  listFiles(root: DriveListRoot): Promise<DriveFile[]>;
  /** One folder's direct children. */
  listFolder(folderId: string): Promise<DriveFolderPage>;
  getContent(file: DriveFile): Promise<string | null>;
  /** A Google Doc's headings; `[]` on any failure but a run-fatal one. */
  getHeadings(file: DriveFile): Promise<DocHeading[]>;
  /** Page or slide starts of the text the last `getContent(file)` returned; forgotten on read. */
  getPageStarts(file: DriveFile): PageStarts | undefined;
  /** True once, after `getContent(file)` answered null, when a retry of the same bytes cannot help. */
  scanUnreadable(file: DriveFile): boolean;
  /**
   * True once, after `getContent(file)` answered null, when the file is a PDF
   * with no text layer that this client has no model reader for (none
   * configured, or the file is over `maxScanPdfBytes`): the same bytes answer
   * the same until the client's reader or limits change. `scanUnreadable`
   * stays false for it, so a record's `meta.content` is unchanged.
   */
  scanTextless(file: DriveFile): boolean;
  /** Model reads since the last call, by counter name, then forgotten. */
  takeModelReads(): Record<string, number>;
  /** The configured exclusions the walks never met (a typo walks the subtree in full). */
  unmatchedExclusions(): string[];
  /** Before anything is written: every exclusion must resolve to a folder. */
  assertExclusionsResolve(): Promise<void>;
  /** The changes feed's resume point as of now; history before it is not reported. */
  getStartPageToken(driveId: string): Promise<string>;
  listChanges(driveId: string, pageToken: string): Promise<DriveChangePage>;
  /** One file by id; null on 404 only. */
  getFile(fileId: string): Promise<DriveFileMetadata | null>;
  /** One folder by id; null on 404, throws on a non-folder. */
  getFolder(folderId: string): Promise<DriveFolderMetadata | null>;
}

interface DriveApiFile {
  id: string;
  /** A STRING in the API's JSON (int64), absent for Google-native types. */
  size?: string;
  name: string;
  webViewLink?: string;
  modifiedTime: string;
  owners?: Array<{ emailAddress?: string }>;
  mimeType: string;
  /** Absent for Google-native types. */
  md5Checksum?: string;
}

function toDriveFile(f: DriveApiFile): DriveFile {
  return {
    id: f.id,
    name: f.name,
    url: normalizeDriveUrl(f.webViewLink ?? `https://drive.google.com/file/d/${f.id}`),
    modifiedTime: f.modifiedTime,
    owners: (f.owners ?? [])
      .map((owner) => owner.emailAddress)
      .filter((email): email is string => typeof email === "string"),
    mimeType: f.mimeType,
    // Absent stays absent: an unknown size is downloaded, not assumed small.
    ...(f.size === undefined ? {} : { size: Number(f.size) }),
    ...(f.md5Checksum === undefined ? {} : { md5Checksum: f.md5Checksum }),
  };
}

/** One file's resource url. */
const fileUrl = (id: string) => `${DRIVE_FILES_URL}/${encodeURIComponent(id)}`;

/** Sorts one listing page's entries into the folder page: folders by id and name, the rest as files. */
function addEntries(page: DriveFolderPage, entries: readonly DriveApiFile[]): void {
  for (const f of entries) {
    if (f.mimeType === FOLDER_MIME) page.folders.push({ id: f.id, name: f.name });
    else page.files.push(toDriveFile(f));
  }
}

/** The raw bytes of an `alt=media` response, never string-coerced. */
function toBytes(data: unknown, fileId: string, name: string): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error(
    `${name}: ${fileId} returned a non-buffer body (${typeof data}) — refusing to guess at bytes; the alt=media response was not binary`,
  );
}

export function createDriveClient(o: DriveClientOptions): DriveHttpClient {
  const name = o.name ?? "drive";
  const limits = { ...DRIVE_LIMITS, ...o.limits };
  const timeoutMs = o.timeoutMs ?? DRIVE_FETCH_TIMEOUT_MS;
  const exclude = o.exclude ?? new Set<string>();
  const skipFolderNames = o.skipFolderNames ?? new Set<string>();
  const skipFileExtensions = o.skipFileExtensions ?? new Set<string>();
  const imageMimes = o.images?.mimes ?? IMAGE_READ_MIMES;
  const figureKinds = o.images?.kinds ?? FIGURE_KINDS;
  const pageStarts = new Map<string, PageStarts>();
  const unreadable = new Set<string>();
  const textless = new Set<string>();
  const skipped = new Set<string>();
  let modelReads: Record<string, number> = {};
  const countRead = (counter: string) => {
    modelReads[counter] = (modelReads[counter] ?? 0) + 1;
  };
  const oversizeContentError = (fileId: string, chars: number) =>
    new Error(
      `${name}: ${fileId} produced ${chars} chars, over the ${limits.maxContentChars} cap — refusing to store a silently truncated document`,
    );

  /** One request through the envelope. */
  function request<T>(
    label: string,
    req: Omit<DriveRequest, "timeoutMs" | "responseType"> & {
      responseType?: DriveRequest["responseType"];
    },
  ): Promise<{ data: T }> {
    const what = `${name}: ${label}`;
    return pacedRetry<{ data: T }>({
      what,
      limiter: o.limiter,
      budgets: o.budgets ?? DRIVE_BUDGETS,
      sleep: o.sleep,
      backoffMs: o.backoffMs ?? ((attempt) => 2 ** attempt * 1000),
      beforeAttempt: o.hooks?.beforeAttempt ? () => o.hooks?.beforeAttempt?.(label) : undefined,
      onSuccess: o.hooks?.onSuccess,
      onRateLimitExhausted: o.hooks?.onRateLimitExhausted
        ? ({ waits }) => o.hooks?.onRateLimitExhausted?.(label, waits)
        : undefined,
      perform: async () => ({
        kind: "ok",
        value: await o.transport<T>({ responseType: "json", ...req, timeoutMs }),
      }),
      classifyError: (err) => {
        // Fatal first: the two failures that must never be retried are the
        // two a status cannot see (a wrapped 403, a missing credential).
        if (isInsufficientScopeError(err) || isCredentialsError(err))
          return { kind: "fatal", error: err };
        const status = errorStatus(err);
        if (status === 429 || (status === 403 && isRateLimitReason(err))) {
          return { kind: "rate_limited", waitMs: driveRetryAfterMs(retryAfterHeader(err)) };
        }
        return status === null || status >= 500
          ? { kind: "transient", error: err, status }
          : { kind: "fatal", error: err };
      },
      onRateLimit: ({ waitMs, waits }) =>
        o.log?.log("drive.rate_limited", { label, waitMs, rateLimitWaits: waits }),
      onTransient: ({ status, attempt, backoffMs, error }) =>
        o.log?.log("drive.transient_error", {
          label,
          status,
          attempt,
          backoffMs,
          error: error instanceof Error ? error.message : String(error),
        }),
    });
  }

  async function getById<T>(id: string, fields: string): Promise<T | null> {
    try {
      const res = await request<T>(`files.get ${id}`, {
        url: fileUrl(id),
        params: { fields, supportsAllDrives: true },
      });
      return res.data;
    } catch (err) {
      if (errorStatus(err) === 404) return null;
      throw err;
    }
  }

  async function listFolder(folderId: string): Promise<DriveFolderPage> {
    // Public, and the id lands inside a query expression.
    assertDriveFolderId(folderId, "listFolder");
    const page: DriveFolderPage = { files: [], folders: [] };
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let pageNumber = 1; ; pageNumber++) {
      if (pageNumber > limits.maxPages) {
        throw new Error(
          `${name}: listing folder ${folderId} exceeded ${limits.maxPages} pages — refusing to loop, and refusing to report a partial listing as a complete one`,
        );
      }
      const res = await request<{ files?: DriveApiFile[]; nextPageToken?: string }>(
        `files.list ${folderId}`,
        {
          url: DRIVE_FILES_URL,
          params: {
            q: `'${folderId}' in parents and trashed = false`,
            fields: `nextPageToken, files(${FIELDS})`,
            pageSize: PAGE_SIZE,
            // Without BOTH, a shared-drive folder answers 200 with no files.
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
            ...(pageToken ? { pageToken } : {}),
          },
        },
      );
      addEntries(page, res.data.files ?? []);
      const next = res.data.nextPageToken;
      if (next === undefined || next === "") return page;
      if (seenTokens.has(next)) {
        throw new Error(
          `${name}: listing folder ${folderId} repeated pagination token — refusing to loop, and refusing to report a partial listing as a complete one`,
        );
      }
      seenTokens.add(next);
      pageToken = next;
    }
  }

  async function downloadBytes(file: DriveFile): Promise<Uint8Array> {
    const res = await request<ArrayBuffer>(`content ${file.id}`, {
      url: fileUrl(file.id),
      params: { alt: "media", supportsAllDrives: true },
      responseType: "arraybuffer",
    });
    return toBytes(res.data, file.id, name);
  }

  /** A text-less PDF: the model reads the pages. Any failure or empty answer leaves the file bodyless. */
  async function readScan(fileId: string, pdf: Uint8Array): Promise<string> {
    // A mark from an earlier attempt must not outlive it.
    unreadable.delete(fileId);
    try {
      const text = (await o.read?.(pdf)) ?? "";
      o.log?.log("drive.content_llm_extracted", { fileId, chars: text.length });
      if (text.trim() === "") unreadable.add(fileId);
      countRead("drive_scans_read");
      return text;
    } catch (err) {
      o.log?.logError("drive.content_llm_extraction_failed", err, { fileId });
      countRead("drive_scans_read_failed");
      // Only an answer a retry cannot change is remembered.
      if (isModelReadLimit(err)) unreadable.add(fileId);
      return "";
    }
  }

  /**
   * Extract one downloaded PDF or OOXML file; a text-less PDF goes to the
   * model reader. Null on a parse failure (logged, marked unreadable when
   * permanent).
   */
  async function extractOffice(
    file: DriveFile,
    office: OfficeExtraction,
    bytes: Uint8Array,
  ): Promise<{ text: string; starts: number[] } | null> {
    // A mark from an earlier attempt must not outlive it.
    textless.delete(file.id);
    // pdf.js transfers (detaches) the buffer it parses, so the model gets a copy.
    const forModel =
      o.read !== undefined &&
      file.mimeType === PDF_MIME &&
      bytes.byteLength <= limits.maxScanPdfBytes
        ? bytes.slice()
        : undefined;
    try {
      const extracted = await office.extract(file.mimeType, bytes, {
        maxUnpackedBytes: limits.maxUnpackedBytes,
      });
      if (extracted.text.trim() === "" && forModel !== undefined) {
        return { text: await readScan(file.id, forModel), starts: [] };
      }
      // Exactly empty answers null below; whitespace is a body and answers it.
      if (extracted.text === "" && file.mimeType === PDF_MIME) textless.add(file.id);
      return extracted;
    } catch (extractErr) {
      o.log?.logError("drive.content_extract_failed", extractErr, {
        fileId: file.id,
        mimeType: file.mimeType,
      });
      const permanent =
        bytes.byteLength === 0 ? file.size === 0 : isPermanentExtractFailure(extractErr);
      if (permanent) unreadable.add(file.id);
      return null;
    }
  }

  /**
   * PDF and OOXML: download, then extract. A file that will not parse is a
   * permanent property of one file, not a failed run, so it answers null
   * (logged at error level, marked unreadable only when the failure is
   * permanent). A zero-byte download is permanent only when Drive lists the
   * file as empty; otherwise it is a transport glitch and is retried.
   */
  async function getOfficeContent(
    file: DriveFile,
    office: OfficeExtraction,
  ): Promise<string | null> {
    if (file.size !== undefined && file.size > limits.maxOfficeBytes) {
      o.log?.log("drive.content_too_large", {
        fileId: file.id,
        mimeType: file.mimeType,
        bytes: file.size,
        cap: limits.maxOfficeBytes,
      });
      unreadable.add(file.id);
      return null;
    }
    // ponytail: an office file with no listed size has no byte ceiling after download; re-check bytes.byteLength like the image path if Drive ever lists an upload without size
    const extracted = await extractOffice(file, office, await downloadBytes(file));
    if (extracted === null) return null;
    const { text, starts } = extracted;
    // A text-less PDF with no reader, or over maxScanPdfBytes, answers
    // `scanTextless`, so a connector with stamps stops downloading it.
    if (text.length === 0) {
      o.log?.log("drive.content_extraction_empty", { fileId: file.id, mimeType: file.mimeType });
      return null;
    }
    if (text.length > limits.maxContentChars) {
      o.log?.logError("drive.content_too_long", oversizeContentError(file.id, text.length), {
        fileId: file.id,
        mimeType: file.mimeType,
        chars: text.length,
      });
      unreadable.add(file.id);
      return null;
    }
    if (starts.length > 0) {
      pageStarts.set(file.id, { unit: file.mimeType === PPTX_MIME ? "slides" : "pages", starts });
    }
    return text;
  }

  /**
   * A figure: the model describes it and the description is the body. A
   * failed model call leaves the file bodyless and is retried next run
   * (unless the answer hit the output limit); a kind outside the figure
   * kinds, an answer with no kind, and an image over the size cap are marked
   * unreadable so they are not paid for again until they change.
   */
  async function getImageContent(file: DriveFile, read: ModelReader): Promise<string | null> {
    unreadable.delete(file.id);
    const oversize = (bytes: number): null => {
      o.log?.log("drive.image_skipped", {
        fileId: file.id,
        reason: "size",
        bytes,
        cap: limits.maxImageBytes,
      });
      unreadable.add(file.id);
      return null;
    };
    if (file.size !== undefined && file.size > limits.maxImageBytes) return oversize(file.size);
    const bytes = await downloadBytes(file);
    if (bytes.byteLength > limits.maxImageBytes) return oversize(bytes.byteLength);
    let reading: { kind: string; body: string } | null;
    try {
      reading = parseImageReading(await read(bytes, file.mimeType), figureKinds);
    } catch (err) {
      o.log?.logError("drive.image_read_failed", err, { fileId: file.id });
      countRead("drive_images_read_failed");
      if (isModelReadLimit(err)) unreadable.add(file.id);
      return null;
    }
    if (reading === null || !figureKinds.has(reading.kind) || reading.body === "") {
      o.log?.log("drive.image_skipped", {
        fileId: file.id,
        reason: "kind",
        kind: reading?.kind ?? null,
      });
      countRead("drive_images_skipped");
      unreadable.add(file.id);
      return null;
    }
    countRead("drive_images_described");
    o.log?.log("drive.image_described", {
      fileId: file.id,
      kind: reading.kind,
      chars: reading.body.length,
    });
    return reading.body;
  }

  return {
    listFolder,

    async listFiles(root) {
      assertDriveFolderId(root.folderId, `root "${root.label}"`);
      // One summary line per root for type skips (thousands of files would
      // bury the log); folder skips are per folder, a decision a reader checks.
      const byExtension = new Map<string, number>();
      const files = await walkDriveFolders(root.folderId, listFolder, {
        skipFolderNames,
        onSkipByName: (folder) =>
          o.log?.log("drive.folder_skipped_by_name", { folderId: folder.id, path: folder.path }),
        skipFileExtensions,
        onSkipFile: (f) => byExtension.set(f.extension, (byExtension.get(f.extension) ?? 0) + 1),
        exclude,
        onSkip: (folder) => {
          skipped.add(folder.id);
          o.log?.log("drive.folder_excluded", { folderId: folder.id, path: folder.path });
        },
      });
      if (byExtension.size > 0) {
        o.log?.log("drive.files_skipped_by_type", {
          label: root.label,
          total: [...byExtension.values()].reduce((a, b) => a + b, 0),
          byExtension: Object.fromEntries([...byExtension].sort((a, b) => b[1] - a[1])),
        });
      }
      return files;
    },

    async getContent(file) {
      if (o.office?.isOfficeMime(file.mimeType)) return getOfficeContent(file, o.office);
      if (o.read !== undefined && imageMimes.has(file.mimeType))
        return getImageContent(file, o.read);
      const exportMime = EXPORT_MIME[file.mimeType];
      if (exportMime === undefined && !isPlainTextMime(file.mimeType)) {
        // ponytail: one line per unsupported file per run; summarise per run like files_skipped_by_type if this event passes ~1k lines a run
        o.log?.log("drive.content_unsupported_type", { fileId: file.id, mimeType: file.mimeType });
        return null;
      }
      // Refused before download when the byte size already proves it is over
      // the character cap: a UTF-8 string is at least a third as many UTF-16
      // units as bytes, so more than 3x the cap in bytes is over it in chars.
      if (
        exportMime === undefined &&
        file.size !== undefined &&
        file.size > 3 * limits.maxContentChars
      ) {
        o.log?.logError(
          "drive.content_too_long",
          new Error(
            `${name}: ${file.id} is ${file.size} bytes, which is over the ${limits.maxContentChars}-character cap however it decodes — skipped without downloading`,
          ),
          { fileId: file.id, mimeType: file.mimeType, bytes: file.size },
        );
        unreadable.add(file.id);
        return null;
      }
      const res = await request<string>(
        `content ${file.id}`,
        exportMime === undefined
          ? {
              url: fileUrl(file.id),
              params: { alt: "media", supportsAllDrives: true },
              responseType: "text",
            }
          : {
              url: `${fileUrl(file.id)}/export`,
              params: { mimeType: exportMime, supportsAllDrives: true },
              responseType: "text",
            },
      );
      if (typeof res.data !== "string") {
        // Coercing would store "[object Object]" as a body, stamped fresh forever.
        throw new Error(
          `${name}: ${file.id} returned a non-string body (${typeof res.data}) — refusing to coerce it; the export/alt=media response was not text`,
        );
      }
      const text = res.data;
      if (text.length > limits.maxContentChars) {
        if (exportMime !== undefined) throw oversizeContentError(file.id, text.length);
        o.log?.logError("drive.content_too_long", oversizeContentError(file.id, text.length), {
          fileId: file.id,
          mimeType: file.mimeType,
          chars: text.length,
        });
        unreadable.add(file.id);
        return null;
      }
      return text;
    },

    async getHeadings(file) {
      try {
        const res = await request<{ tabs?: DocsTab[] }>(`headings ${file.id}`, {
          url: `${DOCS_DOCUMENTS_URL}/${encodeURIComponent(file.id)}`,
          params: { includeTabsContent: true, fields: DOC_HEADINGS_FIELDS },
        });
        return headingsOfDocument(res.data);
      } catch (error) {
        if (o.stopsRun?.(error)) throw error;
        o.log?.logError("drive.headings_failed", error, { fileId: file.id });
        return [];
      }
    },

    getPageStarts(file) {
      const found = pageStarts.get(file.id);
      pageStarts.delete(file.id);
      return found;
    },

    scanUnreadable: (file) => unreadable.delete(file.id),

    scanTextless: (file) => textless.delete(file.id),

    takeModelReads() {
      const reads = modelReads;
      modelReads = {};
      return reads;
    },

    unmatchedExclusions: () => [...exclude].filter((id) => !skipped.has(id)).sort(),

    async assertExclusionsResolve() {
      for (const folderId of exclude) {
        assertDriveFolderId(folderId, "exclusion");
        const res = await request<{ id?: string; mimeType?: string }>(`files.get ${folderId}`, {
          url: fileUrl(folderId),
          params: { fields: "id,mimeType", supportsAllDrives: true },
        });
        if (res.data.mimeType !== FOLDER_MIME) {
          throw new Error(
            `${name}: exclusion ${folderId} is not a folder (mimeType ${JSON.stringify(res.data.mimeType)}). An exclusion names a SUBTREE; an id that resolves to a file, or to nothing, is a typo — and a typo here means the subtree it was meant to skip gets ingested in full.`,
          );
        }
        o.log?.log("drive.exclusion_resolved", { folderId });
      }
    },

    async getStartPageToken(driveId) {
      const res = await request<{ startPageToken?: string }>("changes.getStartPageToken", {
        url: `${DRIVE_CHANGES_URL}/startPageToken`,
        params: { driveId, supportsAllDrives: true },
      });
      const token = res.data.startPageToken;
      if (typeof token !== "string" || token === "") {
        throw new Error(
          `${name}: changes.getStartPageToken returned no token for drive ${driveId}`,
        );
      }
      return token;
    },

    async listChanges(driveId, pageToken) {
      const res = await request<DriveChangePage>("changes.list", {
        url: DRIVE_CHANGES_URL,
        params: {
          pageToken,
          driveId,
          pageSize: PAGE_SIZE,
          fields: CHANGES_FIELDS,
          includeItemsFromAllDrives: true,
          supportsAllDrives: true,
        },
      });
      return res.data;
    },

    async getFile(fileId) {
      const file = await getById<DriveApiFile & { parents?: string[]; trashed?: boolean }>(
        fileId,
        `${FIELDS},parents,trashed`,
      );
      if (file === null) return null;
      return {
        ...toDriveFile(file),
        ...(file.parents === undefined ? {} : { parents: file.parents }),
        ...(file.trashed === undefined ? {} : { trashed: file.trashed }),
      };
    },

    async getFolder(folderId) {
      assertDriveFolderId(folderId, "ancestry");
      const folder = await getById<{
        id: string;
        name: string;
        mimeType: string;
        parents?: string[];
      }>(folderId, "id,name,mimeType,parents");
      if (folder === null) return null;
      if (folder.mimeType !== FOLDER_MIME) {
        throw new Error(
          `${name}: ${folderId} was named as a parent but is not a folder (mimeType ${JSON.stringify(folder.mimeType)})`,
        );
      }
      return {
        id: folder.id,
        name: folder.name,
        ...(folder.parents === undefined ? {} : { parents: folder.parents }),
      };
    },
  };
}
