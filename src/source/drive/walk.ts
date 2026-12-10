/**
 * The recursive folder walk every Drive client shares, and the id checks
 * that keep untrusted ids out of `files.list` query expressions. Pure: the
 * walk composes a single-folder lister it is handed.
 */
import type { DriveFile, DriveFolderLister, DriveFolderPage } from "./types.ts";

export const FOLDER_MIME = "application/vnd.google-apps.folder";

/** Drive ids are url-safe base64. */
const DRIVE_ID_SHAPE = /^[A-Za-z0-9_-]+$/;

/** Levels the walk lists before it refuses the next one (the root is level 0). */
export const MAX_FOLDER_DEPTH = 20;

/** Sibling folders listed at once. A tree is latency, not computation. */
export const WALK_CONCURRENCY = 8;

/** True when `id` has the shape of a Drive id. */
export function isDriveFileId(id: string): boolean {
  return DRIVE_ID_SHAPE.test(id);
}

/**
 * Folder ids are interpolated into `files.list` query expressions, and they
 * arrive from an untrusted roots file and from the API's own listings. A
 * quote would end the term and change the query, so every hop is checked.
 */
export function assertDriveFolderId(folderId: string, where: string): void {
  if (!DRIVE_ID_SHAPE.test(folderId)) {
    throw new Error(
      // ponytail: walk errors say drive-adapter: while the client says its name (production's wording, kept for the swap); unify once the consumer no longer pins these messages
      `drive-adapter: malformed folder id ${JSON.stringify(folderId)} at ${where} — Drive ids are url-safe base64 characters only`,
    );
  }
}

/** `webViewLink` with its query string dropped (`usp=drivesdk` and the like); an unparseable url passes through. */
export function normalizeDriveUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  parsed.search = "";
  return parsed.toString();
}

/** A file name's extension, lower-case, without the dot, or "" (a leading-dot name has none). */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Options for `walkDriveFolders`. The default walks everything and says nothing. */
export interface WalkOptions {
  /**
   * Folder ids the walk neither lists nor descends into. Excluding archives
   * whatever is stored under the folder, the same as removing a root, so an
   * exclusion set must be reviewed like one.
   */
  readonly exclude?: ReadonlySet<string>;
  /** Called once per excluded folder met. */
  readonly onSkip?: (folder: { id: string; path: string }) => void;
  /** Folder names (lower-case) never descended into, wherever they appear. */
  readonly skipFolderNames?: ReadonlySet<string>;
  readonly onSkipByName?: (folder: { id: string; path: string }) => void;
  /** File extensions (lower-case, no dot) never listed. */
  readonly skipFileExtensions?: ReadonlySet<string>;
  readonly onSkipFile?: (file: { id: string; path: string; extension: string }) => void;
}

type FolderAt = { id: string; path: string };

/** `name`'s path under `folder`. */
const pathUnder = (folder: FolderAt, name: string) =>
  folder.path === "" ? name : `${folder.path}/${name}`;

/** One page's files with their paths set, minus the skipped extensions. */
function keptFiles(folder: FolderAt, page: DriveFolderPage, options: WalkOptions): DriveFile[] {
  const kept: DriveFile[] = [];
  for (const file of page.files) {
    const path = pathUnder(folder, file.name);
    const extension = fileExtension(file.name);
    if (extension !== "" && options.skipFileExtensions?.has(extension)) {
      options.onSkipFile?.({ id: file.id, path, extension });
      continue;
    }
    kept.push({ ...file, path });
  }
  return kept;
}

/** One page's subfolders still to walk: each checked, visited once, and not skipped. */
function childFolders(
  folder: FolderAt,
  page: DriveFolderPage,
  visited: Set<string>,
  exclude: ReadonlySet<string>,
  options: WalkOptions,
): FolderAt[] {
  const next: FolderAt[] = [];
  for (const child of page.folders) {
    assertDriveFolderId(child.id, `subfolder of ${folder.id}`);
    if (visited.has(child.id)) continue;
    visited.add(child.id);
    const path = pathUnder(folder, child.name);
    // After `visited`, so a folder reachable by two paths is reported once.
    if (exclude.has(child.id)) {
      options.onSkip?.({ id: child.id, path });
      continue;
    }
    if (options.skipFolderNames?.has(child.name.toLowerCase())) {
      options.onSkipByName?.({ id: child.id, path });
      continue;
    }
    next.push({ id: child.id, path });
  }
  return next;
}

/**
 * Breadth-first listing under `rootId`: every file beneath it, folders
 * excluded, each file's `path` set to its place under the root.
 *
 * - A folder is marked visited when it is enqueued, so a folder with two
 *   parents (Drive allows it, so cycles are possible) is listed once. A
 *   file reachable by two paths comes back once per folder holding it; the
 *   caller dedupes.
 * - Past `MAX_FOLDER_DEPTH` levels it THROWS: a silent stop would report a
 *   partial listing as complete, and a complete listing authorizes archival.
 * - A level's siblings are listed `WALK_CONCURRENCY` at a time and consumed
 *   in frontier order, so the output is exactly what a serial walk returns.
 * - A root that is also excluded throws rather than walking nothing.
 */
export async function walkDriveFolders(
  rootId: string,
  list: DriveFolderLister,
  options: WalkOptions = {},
): Promise<DriveFile[]> {
  assertDriveFolderId(rootId, "root");
  const exclude = options.exclude ?? new Set<string>();
  if (exclude.has(rootId)) {
    throw new Error(
      `drive-adapter: root ${rootId} is also in the exclusion list — a root that is excluded is a contradiction between two reviewed lists, not an empty walk. Remove it from one of them.`,
    );
  }
  const files: DriveFile[] = [];
  const visited = new Set<string>([rootId]);
  let frontier: FolderAt[] = [{ id: rootId, path: "" }];

  for (let depth = 0; frontier.length > 0; depth++) {
    if (depth >= MAX_FOLDER_DEPTH) {
      throw new Error(
        `drive-adapter: folder walk exceeded ${MAX_FOLDER_DEPTH} levels under ${rootId} — refusing to descend further (a partial listing must never be reported as a complete one)`,
      );
    }
    const pages: DriveFolderPage[] = [];
    for (let at = 0; at < frontier.length; at += WALK_CONCURRENCY) {
      const slice = frontier.slice(at, at + WALK_CONCURRENCY);
      pages.push(...(await Promise.all(slice.map((folder) => list(folder.id)))));
    }
    const next: FolderAt[] = [];
    for (const [at, page] of pages.entries()) {
      const folder = frontier[at] as FolderAt;
      // A loop, not a spread: one folder may hold a million children.
      for (const kept of keptFiles(folder, page, options)) files.push(kept);
      for (const child of childFolders(folder, page, visited, exclude, options)) next.push(child);
    }
    frontier = next;
  }
  return files;
}
