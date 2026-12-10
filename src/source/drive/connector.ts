/**
 * Drive folders as a `Connector` (target §4): the listing and the fetch.
 * The mapping (which file becomes which entity, how a body is split into
 * parts) stays the app's.
 *
 * THE LISTING is every file under every root, walked through the client's
 * exclusions. It is not incremental (no cursor), and it is complete only
 * when every root listed and none listed empty: a root that fails to list
 * throws (the run fails, nothing is archived), and a root that lists ZERO
 * files is counted as excluded, which makes the listing incomplete, so
 * `reconcileListing` archives nothing that run. An empty root is what a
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
 * KNOWN COST: the source contract has no pre-fetch version stamp, so every
 * listed file is fetched every run and skipped after the fetch when its hash
 * is unchanged. A large corpus wants the changes feed (`listChanges`) or
 * that stamp on the contract.
 */
import { type Connector, type ConnectorRef, contentHashOf, type SourceRecord } from "../index.ts";
import { type DocHeading, GOOGLE_DOC_MIME } from "./anchors.ts";
import type { DriveHttpClient } from "./client.ts";
import type { DriveFile, DriveListRoot, PageStarts } from "./types.ts";

export interface DriveConnectorOptions {
  readonly client: Pick<
    DriveHttpClient,
    "listFiles" | "getContent" | "getHeadings" | "getPageStarts" | "scanUnreadable"
  >;
  readonly roots: readonly DriveListRoot[];
  /** Default `"drive"`. */
  readonly surface?: string;
  /** Ask the Docs API for a Google Doc's headings. Default true. */
  readonly headings?: boolean;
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

export function driveConnector(o: DriveConnectorOptions): Connector {
  const surface = o.surface ?? "drive";
  if (o.roots.length === 0) throw new Error("drive connector: no roots");
  const listed = new Map<string, DriveFile>();

  return {
    surface,
    capabilities: { incremental: false, completeListing: true },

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
        refs,
        ...(empty > 0 ? { excluded: [{ reason: "root listed no files", count: empty }] } : {}),
      };
    },

    fetch: async (ref): Promise<SourceRecord> => {
      const file = listed.get(ref.externalId);
      if (file === undefined) {
        throw new Error(`drive read: ${ref.externalId} was not in this run's listing`);
      }
      const text = await o.client.getContent(file);
      const meta =
        text === null
          ? recordMeta(file, o.client.scanUnreadable(file) ? "unreadable" : "none")
          : recordMeta(file, "text", {
              pageStarts: o.client.getPageStarts(file),
              headings:
                (o.headings ?? true) && file.mimeType === GOOGLE_DOC_MIME
                  ? await o.client.getHeadings(file)
                  : [],
            });
      // ponytail: a failed headings read stores no headings, so a flapping Docs API flips the content hash; keep the last headings if drive.headings_failed passes a few per run
      const fields = {
        title: file.name,
        body: text ?? "",
        url: file.url,
        updatedAt: file.modifiedTime === "" ? null : file.modifiedTime,
        meta,
      };
      return { nativeId: ref.externalId, contentHash: contentHashOf(fields), ...fields };
    },
  };
}
