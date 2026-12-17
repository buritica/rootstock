/**
 * One Notion data source as a `Connector` (target §4): the change listing
 * and the fetch. The mapping (which row becomes which entity, which property
 * becomes which attr) stays the app's.
 *
 * THE LISTING. The query is sorted newest edit first, so a walk from a stored
 * watermark stops as soon as it crosses it instead of reading the whole
 * database; the refs come back oldest first, because the runner stores the
 * cursor of each committed batch's last ref and a descending order would
 * move it backwards. The comparison is `>=`: Notion truncates
 * `last_edited_time` to the minute, so a strict `>` would lose every edit in
 * the watermark's own minute, for good. The boundary minute is listed again
 * and the content hash skips it. A walk that hits the page ceiling throws
 * rather than report the newest rows as the whole change set: everything
 * past the ceiling is older and would sit behind the watermark forever.
 *
 * A listing from no cursor (a first run, a sweep) is every live row, so it
 * says `complete: true` and absence may mean removal; a listing from a
 * watermark says it is not complete. A trashed row is not listed and is
 * reported in `gone` (the source's own word that it went). A row Notion
 * returns in a shape that cannot be read is counted as excluded, and makes
 * that listing incomplete, so it archives nothing by absence.
 *
 * A fetch that fails (a page trashed between the listing and the read is a
 * `NotionNotFoundError`, or the trash refusal below) throws, so the runner
 * quarantines that record and the run goes on; `classify` calls both
 * `gone`. `confirm` and `refOf` read one page.
 */
import { type Connector, type ConnectorRef, fieldsV1, type SourceDoc } from "../connector.ts";
import { contentHashOf } from "../record.ts";
import { NotionNotFoundError } from "./client.ts";
import { bodyWithAnchors, type NotionMarkup, propertiesBody, titleOf } from "./render.ts";
import type { NotionHttpClient, NotionPage, NotionParent } from "./types.ts";

/** Sorts below every real `last_edited_time`: the pin for a row that has none. */
const EPOCH = "1970-01-01T00:00:00.000Z";

export interface NotionConnectorOptions {
  readonly client: Pick<NotionHttpClient, "queryEdited" | "fetchPage" | "fetchBlocks">;
  readonly dataSourceId: string;
  /** Default `"notion"`. */
  readonly surface?: string;
  /** Must match the client's `blocks.markup`. Default `"plain"`. */
  readonly markup?: NotionMarkup;
  /** The title of a row with no title text. Default `"(untitled)"`. */
  readonly untitled?: string;
  /** Query pages one listing may read before it refuses. Default 1,000 (100,000 rows). */
  readonly maxQueryPages?: number;
  /** When the blocks render empty, the body is the row's properties as `Key: value` lines. Default true. */
  readonly propertiesWhenEmpty?: boolean;
}

/** What a Notion record's `meta` carries for the mapping. */
export interface NotionRecordMeta {
  readonly properties: NotionPage["properties"];
  readonly parent: NotionParent;
  /** Notion user ids mentioned in the body, first seen first, never names. */
  readonly mentions: readonly string[];
  /** `[charOffset, dashless block id]` per heading in `body`. */
  readonly anchors: readonly (readonly [number, string])[];
}

function definedOnly<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Thrown when a page read on a cache miss is in Notion's trash. */
export class NotionTrashedError extends Error {
  constructor(dataSourceId: string, id: string) {
    super(`notion read (${dataSourceId}): page ${id} is in Notion's trash`);
    this.name = "NotionTrashedError";
  }
}

export function notionConnector(o: NotionConnectorOptions): Connector {
  const surface = o.surface ?? "notion";
  const maxPages = o.maxQueryPages ?? 1_000;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new Error(`notion connector: maxQueryPages must be a positive integer, got ${maxPages}`);
  }
  // Pages the listing already read, so a fetch does not ask for them again.
  // A miss reads the page: an optimization, never a correctness dependency.
  const listed = new Map<string, NotionPage>();

  return {
    surface,
    capabilities: { incremental: true, canBeComplete: true },
    hashRule: fieldsV1,
    cursorOf: (ref) => ref.cursor,

    async list(cursor) {
      const since = typeof cursor === "string" && cursor !== "" ? cursor : null;
      listed.clear();
      const dated: ConnectorRef[] = [];
      const undated: ConnectorRef[] = [];
      const gone: string[] = [];
      let malformed = 0;
      let next: string | null = null;
      let done = false;
      walk: for (let p = 0; p < maxPages; p++) {
        const page = await o.client.queryEdited(o.dataSourceId, next);
        malformed += page.malformed;
        for (const row of page.results) {
          if (row.archived) {
            gone.push(row.id);
            continue;
          }
          if (row.lastEditedTime === "") {
            // No sort key: listed (real content must not vanish from the
            // counts) but pinned to the incoming watermark, first, so it
            // never moves the cursor past rows it says nothing about.
            undated.push({ externalId: row.id, cursor: since ?? EPOCH });
            listed.set(row.id, row);
            continue;
          }
          if (since !== null && row.lastEditedTime < since) {
            done = true;
            break walk;
          }
          dated.push({ externalId: row.id, cursor: row.lastEditedTime });
          listed.set(row.id, row);
        }
        if (!page.hasMore || !page.nextCursor) {
          done = true;
          break;
        }
        next = page.nextCursor;
      }
      if (!done) {
        throw new Error(
          `notion list (${o.dataSourceId}): walk exceeded ${maxPages} query pages without reaching the watermark — refusing to report a partial walk as complete`,
        );
      }
      const complete =
        since !== null
          ? { complete: false as const, reason: "listed from a watermark" }
          : malformed > 0
            ? { complete: false as const, reason: `${malformed} malformed rows` }
            : (true as const);
      return {
        refs: [...undated, ...dated.reverse()],
        ...(malformed > 0 ? { excluded: [{ reason: "malformed row", count: malformed }] } : {}),
        ...(gone.length > 0 ? { gone } : {}),
        complete,
      };
    },

    classify: (err) =>
      err instanceof NotionNotFoundError || err instanceof NotionTrashedError
        ? "gone"
        : "transient",

    async confirm(id) {
      try {
        const page = await o.client.fetchPage(id);
        return page.archived ? "gone" : "present";
      } catch (err) {
        return err instanceof NotionNotFoundError ? "gone" : "unknown";
      }
    },

    async refOf(id) {
      try {
        const page = await o.client.fetchPage(id);
        if (page.archived) return null;
        listed.set(page.id, page);
        return { externalId: id, cursor: null };
      } catch (err) {
        if (err instanceof NotionNotFoundError) return null;
        throw err;
      }
    },

    fetch: async (ref): Promise<SourceDoc> => {
      const page = listed.get(ref.externalId) ?? (await o.client.fetchPage(ref.externalId));
      // The listing skips trashed rows; a page read on a cache miss gets the
      // same rule, so a trashed page is never indexed as live.
      if (page.archived) {
        throw new NotionTrashedError(o.dataSourceId, ref.externalId);
      }
      const blocks = await o.client.fetchBlocks(page.id);
      const rendered = bodyWithAnchors(blocks, { markup: o.markup ?? "plain" });
      const body =
        rendered.body === "" && (o.propertiesWhenEmpty ?? true)
          ? propertiesBody(page)
          : rendered.body;
      const mentions = [...new Set(blocks.flatMap((b) => b.mentions.map((m) => m.userId)))];
      const meta: NotionRecordMeta = {
        properties: page.properties,
        parent: definedOnly(page.parent ?? {}),
        mentions,
        anchors: rendered.anchors,
      };
      const fields = {
        title: titleOf(page, o.untitled),
        body,
        url: page.url,
        updatedAt: page.lastEditedTime === "" ? null : page.lastEditedTime,
        meta: meta as unknown as Record<string, unknown>,
      };
      // The listed id, verbatim: the runner matches the doc back to its ref.
      return {
        externalId: ref.externalId,
        nativeId: ref.externalId,
        contentHash: contentHashOf(fields),
        ...fields,
      };
    },
  };
}
