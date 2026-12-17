/**
 * Drive folders as a `Connector` (target §4): the listing and the fetch.
 * The mapping (which file becomes which entity, how a body is split into
 * parts) stays the app's.
 *
 * THE LISTING is every file under every root, walked through the client's
 * exclusions. It is not incremental (no cursor), and it is complete only
 * when every root listed and none listed empty: a root that fails to list
 * throws (the run fails, nothing is archived), and a root that lists ZERO
 * files makes the listing say it is not complete, so nothing is archived
 * by absence that run. An empty root is what a
 * revoked share, a moved folder and an outage all look like; only one of
 * those means "everything under it is gone". A file listed under two roots
 * or two parents is listed once.
 *
 * THE FETCH is the file's text, or "" when the client has none for it (an
 * unsupported type, a scan with no reader, an upload over a cap; a
 * Google-native export over the cap throws instead); `meta.content`
 * says which, so a mapping can keep a bodyless reference row. A Google Doc
 * also carries its headings and a PDF or PPTX its page or slide starts, for
 * section links and page citations (`anchoredPartUrls`, `partPageRanges`).
 *
 * VERSION STAMPS (opt-in, `stamps`). Without them every listed file is
 * fetched every run and skipped after the fetch when its hash is unchanged.
 * With a store, the listing reads each file's last stamp (the listing's
 * facts about the file, `modifiedTime` and `md5Checksum` among them, and the
 * content hash its fetch produced) and, when the file lists the same, puts
 * that hash on the ref: the runner's skip before fetch compares it with the
 * stored hash, so an unchanged file counts `unchanged` without a download,
 * and a stamp the database does not hold (a load that failed) is fetched as
 * before. The store is only a hint; the stored hash decides. A fetch writes
 * a stamp only when fetching the same version again cannot change its
 * record: text, `unreadable`, or a PDF with no text layer and no reader for
 * it (`scanTextless`). A Google Doc that came back with no headings is not
 * stamped, since a failed Docs read looks the same, nor is a file listed with
 * neither `modifiedTime` nor `md5Checksum`. The stamp covers the
 * file, not how it is read: after adding a model reader, raising a limit or
 * changing the extractor (or anything else that changes the record), clear the
 * store so settled files are fetched once more.
 */
import { type Connector, type ConnectorRef, fieldsV1, type SourceDoc } from "../connector.ts";
import { contentHashOf } from "../record.ts";
import { type DocHeading, GOOGLE_DOC_MIME } from "./anchors.ts";
import type { DriveHttpClient } from "./client.ts";
import type { DriveFile, DriveListRoot, PageStarts } from "./types.ts";

/** What a stamp store keeps per file id. */
export interface DriveStamp {
  /** The listing's facts about the file, hashed; opaque to the store. */
  readonly version: string;
  /** The content hash the fetch of that version produced. */
  readonly contentHash: string;
}

/** Where `driveConnector` keeps its version stamps between runs: the app's storage. */
export interface DriveStampStore {
  /** The stamps held for these file ids (absent: none). Called once per listing; a throw fails the listing. */
  read(ids: readonly string[]): Promise<ReadonlyMap<string, DriveStamp>>;
  /** Called after each fetch whose outcome a refetch of the same version cannot change; a throw fails that fetch. */
  write(id: string, stamp: DriveStamp): Promise<void>;
}

export interface DriveConnectorOptions {
  readonly client: Pick<
    DriveHttpClient,
    "listFiles" | "getContent" | "getHeadings" | "getPageStarts" | "scanUnreadable"
  > &
    Partial<Pick<DriveHttpClient, "scanTextless">>;
  readonly roots: readonly DriveListRoot[];
  /** Default `"drive"`. */
  readonly surface?: string;
  /** Ask the Docs API for a Google Doc's headings. Default true. */
  readonly headings?: boolean;
  /** Version stamps: skip the fetch of a file that lists as it did when last fetched. Default none (every file is fetched). */
  readonly stamps?: DriveStampStore;
}

/** What a Drive record's `meta` carries for the mapping. */
export interface DriveRecordMeta {
  readonly mimeType: string;
  readonly path?: string;
  readonly owners?: readonly string[];
  /** `"text"`: the body is the file's text. `"none"`: no text this run, retried next run. `"unreadable"`: a retry of the same bytes cannot help. */
  readonly content: "text" | "none" | "unreadable";
  readonly headings?: readonly DocHeading[];
  readonly pageStarts?: PageStarts;
}

/** A record's `meta`: the file's description, how its body came out, and its anchors. */
function recordMeta(
  file: DriveFile,
  content: DriveRecordMeta["content"],
  anchors: { headings?: readonly DocHeading[]; pageStarts?: PageStarts | undefined } = {},
) {
  const { headings = [], pageStarts } = anchors;
  return {
    mimeType: file.mimeType,
    ...(file.path === undefined ? {} : { path: file.path }),
    ...(file.owners === undefined ? {} : { owners: file.owners }),
    content,
    ...(headings.length > 0 ? { headings } : {}),
    ...(pageStarts === undefined ? {} : { pageStarts }),
  } satisfies DriveRecordMeta;
}

/** True when an edit to the file shows in its listing: without either fact a stamp would hold forever. */
const isDated = (file: DriveFile) => Boolean(file.modifiedTime) || file.md5Checksum !== undefined;

/** The file as listed, and the option that changes what its fetch reads, hashed (sorted-key JSON, sha256). */
const versionOf = (file: DriveFile, headings: boolean) =>
  contentHashOf({ body: "", meta: { file, headings } });

export function driveConnector(o: DriveConnectorOptions): Connector {
  const surface = o.surface ?? "drive";
  const headings = o.headings ?? true;
  if (o.roots.length === 0) throw new Error("drive connector: no roots");
  const listed = new Map<string, DriveFile>();

  /** The last fetch's hash on each ref whose file lists as it did then. */
  async function stamped(refs: ConnectorRef[], stamps: DriveStampStore): Promise<ConnectorRef[]> {
    const held = await stamps.read(refs.map((r) => r.externalId));
    return refs.map((ref) => {
      const stamp = held.get(ref.externalId);
      const file = listed.get(ref.externalId) as DriveFile;
      return stamp !== undefined && stamp.version === versionOf(file, headings)
        ? { ...ref, contentHash: stamp.contentHash }
        : ref;
    });
  }

  /** The record's meta for what `getContent` answered, and whether a refetch of this version cannot change it. */
  async function metaOf(file: DriveFile, text: string | null) {
    if (text === null) {
      // Both marks are read once, so both are always taken.
      const unreadable = o.client.scanUnreadable(file);
      const textless = o.client.scanTextless?.(file) ?? false;
      return {
        meta: recordMeta(file, unreadable ? "unreadable" : "none"),
        settled: unreadable || textless,
      };
    }
    const isDoc = headings && file.mimeType === GOOGLE_DOC_MIME;
    // ponytail: a failed headings read stores no headings, so a flapping Docs API flips the content hash; keep the last headings if drive.headings_failed passes a few per run
    const meta = recordMeta(file, "text", {
      pageStarts: o.client.getPageStarts(file),
      headings: isDoc ? await o.client.getHeadings(file) : [],
    });
    return { meta, settled: !isDoc || meta.headings !== undefined };
  }

  return {
    surface,
    capabilities: { incremental: false, canBeComplete: true },
    hashRule: fieldsV1,
    cursorOf: () => null,

    async list() {
      listed.clear();
      const refs: ConnectorRef[] = [];
      let empty = 0;
      for (const root of o.roots) {
        const files = await o.client.listFiles(root);
        if (files.length === 0) empty += 1;
        for (const file of files) {
          if (listed.has(file.id)) continue;
          listed.set(file.id, file);
          refs.push({ externalId: file.id, cursor: null });
        }
      }
      return {
        refs: o.stamps === undefined ? refs : await stamped(refs, o.stamps),
        complete:
          empty > 0
            ? {
                complete: false as const,
                reason: `${empty} of ${o.roots.length} roots listed no files`,
              }
            : (true as const),
      };
    },

    fetch: async (ref): Promise<SourceDoc> => {
      const file = listed.get(ref.externalId);
      if (file === undefined) {
        throw new Error(`drive read: ${ref.externalId} was not in this run's listing`);
      }
      const text = await o.client.getContent(file);
      const { meta, settled } = await metaOf(file, text);
      const fields = {
        title: file.name,
        body: text ?? "",
        url: file.url,
        updatedAt: file.modifiedTime === "" ? null : file.modifiedTime,
        meta,
      };
      const contentHash = contentHashOf(fields);
      if (o.stamps !== undefined && settled && isDated(file)) {
        await o.stamps.write(ref.externalId, { version: versionOf(file, headings), contentHash });
      }
      return { externalId: ref.externalId, nativeId: ref.externalId, contentHash, ...fields };
    },
  };
}
