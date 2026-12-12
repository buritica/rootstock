/** One file as the Drive API describes it, trimmed to what ingest reads. */
export interface DriveFile {
  readonly id: string;
  readonly name: string;
  /** `webViewLink` with its query string dropped (`normalizeDriveUrl`). */
  readonly url: string;
  /** ISO-8601, the source's last-modified stamp. */
  readonly modifiedTime: string;
  /**
   * Absent when the client cannot see owners. Absence is not `[]`: an empty
   * list is a claim ("this file has no owners") that a mapping would store.
   */
  readonly owners?: string[];
  readonly mimeType: string;
  /** Folders under the root joined by "/", ending in the file's own name. Set by the walk. */
  readonly path?: string;
  /** Bytes, when Drive reports them (never for Google-native types). Absent means unknown. */
  readonly size?: number;
  /** The bytes' MD5, when Drive reports one (never for Google-native types). */
  readonly md5Checksum?: string;
}

/** One folder's direct children, as a single-folder listing returns them. */
export interface DriveFolderPage {
  files: DriveFile[];
  folders: Array<{ id: string; name: string }>;
}

/** Lists ONE folder's direct children. The walk composes these. */
export type DriveFolderLister = (folderId: string) => Promise<DriveFolderPage>;

/** A root a client lists: a folder id and the label log lines and errors name it by. */
export interface DriveListRoot {
  readonly folderId: string;
  readonly label: string;
}

/** Where each page (PDF) or slide (PPTX) starts in a file's extracted text. */
export interface PageStarts {
  unit: "pages" | "slides";
  starts: number[];
}

/**
 * One record from Drive's `changes.list` feed. Every field but `fileId` is
 * optional because Drive omits `file` on a removal and on a drive-level
 * change, and because this arrives off the network.
 */
export interface DriveChange {
  /** Absent on a drive-level change (`changeType: "drive"`). */
  fileId?: string;
  /** The file is gone or no longer visible to this credential. */
  removed?: boolean;
  changeType?: string;
  /** When Drive recorded the change (ISO-8601). */
  time?: string;
  file?: {
    name?: string;
    mimeType?: string;
    modifiedTime?: string;
    /** One level only. */
    parents?: string[];
    trashed?: boolean;
    owners?: Array<{ emailAddress?: string }>;
  };
}

/**
 * One page of the feed. Drive sends `nextPageToken` on every page but the
 * last and `newStartPageToken` on the last one only, which is the walk's
 * termination rule.
 */
export interface DriveChangePage {
  changes?: DriveChange[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

/** A file as `files.get` describes it: `DriveFile` plus where it sits. */
export interface DriveFileMetadata extends DriveFile {
  /** One level only. */
  readonly parents?: string[];
  readonly trashed?: boolean;
}

/** A folder as `files.get` describes it: enough to walk up and name a path. */
export interface DriveFolderMetadata {
  id: string;
  name: string;
  parents?: string[];
}
