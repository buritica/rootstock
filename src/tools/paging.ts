/**
 * Search paging (target §7). Every page is cut from one ranking, read to
 * `maxDepth` whatever the offset: legs read only as deep as the page would
 * fuse into a different order on each page, so a record could come twice or
 * never. Stateless: pages are stable while the corpus is and the query embeds.
 * A page whose embed failed (`coverage.queryEmbedded` false) is ranked by words
 * only, so it can repeat or skip records beside the others.
 */
import * as z from "zod/v4";
import type { Hit } from "../graph/index.ts";

export interface PagingOptions {
  /**
   * How many fused results can be paged through, and how many rows each leg
   * reads on every search: 200 by default, at least `limits.searchMax`. Each
   * page also embeds the query again: cache it in the app's embedder. The
   * vector leg takes four times as many nearest vectors (`candidates`), and an
   * HNSW index gives at most `hnsw.ef_search` (40 unless raised; 804 covers the
   * default depth): a list that ran short says so in `truncated.vector`.
   */
  readonly maxDepth?: number;
  /** The most matches `count` reports, 200 by default. The database still finds every match first. */
  readonly countCap?: number;
}

/** A call search refuses with a message the client can read: numbers and fixed words only. */
export class SearchRefusedError extends Error {
  override readonly name = "SearchRefusedError";
}

export interface SearchPage {
  readonly offset: number;
  /**
   * Pass it as `offset` to read on; null when the list ended or reading
   * stopped at `maxDepth`. The last page before `maxDepth` may need a smaller
   * `limit`, which `guidance` names.
   */
  readonly nextOffset: number | null;
}

export interface SearchCount {
  /** Distinct matching records, counted to `countCap`. The vector leg has no threshold, so it is never counted. */
  readonly matched: number;
  /** There are more than `matched`. */
  readonly capped: boolean;
  /** What a counted record matched: every word, any word, or (with no query) the filters. */
  readonly basis: "lexical-all" | "lexical-any" | "filters";
}

/** The part of the ranking one call asks for. */
export interface PageWindow {
  readonly offset: number;
  readonly limit: number;
  /** Rows read per leg, and the deepest result a page can reach. */
  readonly depth: number;
}

/** Added to search's description when the app turns paging on (`PackDeps.paging`). */
export const PAGING_NOTE =
  " Results come in pages: pass `page.nextOffset` as `offset` to read on, until it is null. Set `count` to also get how many records match.";

export const PAGING_INPUTS = {
  offset: z.number().int().min(0).optional().describe("Skip this many results."),
  count: z.boolean().optional().describe("Also count the records that match, up to a cap."),
};

export const PAGING_OUTPUTS = {
  page: z.object({ offset: z.number(), nextOffset: z.number().nullable() }).optional(),
  count: z
    .object({
      matched: z.number(),
      capped: z.boolean(),
      basis: z.enum(["lexical-all", "lexical-any", "filters"]),
    })
    .optional(),
};

const atLeast = (name: string, value: number, min: number) => {
  if (!Number.isInteger(value) || value < min)
    throw new Error(`search: paging.${name} must be an integer of at least ${min}, got ${value}`);
  return value;
};

/** The paging options with their defaults. Throws on a bad one. */
export function pagingPolicy(o: PagingOptions, searchMax: number): Required<PagingOptions> {
  return {
    maxDepth: atLeast("maxDepth", o.maxDepth ?? 200, searchMax),
    countCap: atLeast("countCap", o.countCap ?? 200, 1),
  };
}

/** The window at `offset`; refuses one that ends past `maxDepth`. */
export function pageWindow(offset: number, limit: number, maxDepth: number): PageWindow {
  if (!Number.isInteger(offset) || offset < 0)
    throw new SearchRefusedError(`offset must be a whole number, 0 or more; got ${offset}`);
  if (offset + limit > maxDepth) {
    const hint =
      offset < maxDepth
        ? `use a limit of at most ${maxDepth - offset}`
        : "use a narrower query to see other results";
    throw new SearchRefusedError(
      `offset ${offset} with limit ${limit} goes past result ${maxDepth}, the deepest search reads; ${hint}`,
    );
  }
  return { offset, limit, depth: maxDepth };
}

/**
 * One page of a ranking read to `w.depth`. Each leg's list is cut to the same
 * window, so the first page's legs are what an unpaged search returns. A
 * `truncated` key is true when its list goes on after the page; `fused` is
 * also true when the list ended only because a leg stopped reading.
 */
export function cutPage(
  w: PageWindow,
  all: {
    readonly legs: Readonly<Record<string, readonly Hit[]>>;
    readonly truncated: Readonly<Record<string, boolean>>;
    /** Read one past the depth, so a longer list shows. */
    readonly fused: readonly Hit[];
  },
): {
  legs: Record<string, readonly Hit[]>;
  truncated: Record<string, boolean>;
  fused: readonly Hit[];
  page: SearchPage;
} {
  const end = w.offset + w.limit;
  const legs: Record<string, readonly Hit[]> = {};
  const truncated: Record<string, boolean> = {};
  for (const [name, items] of Object.entries(all.legs)) {
    legs[name] = items.slice(w.offset, end);
    truncated[name] = Boolean(all.truncated[name]) || items.length > end;
  }
  const more = all.fused.length > end;
  truncated.fused = more || Object.values(all.truncated).includes(true);
  return {
    legs,
    truncated,
    fused: all.fused.slice(w.offset, end),
    page: { offset: w.offset, nextOffset: more && end < w.depth ? end : null },
  };
}

const MATCH = {
  "lexical-all": ["matches (every word)", "match (every word)"],
  "lexical-any": ["matches (any word)", "match (any word)"],
  filters: ["passes the filters", "pass the filters"],
} as const;

function countLine(c: SearchCount): string {
  const line = `${c.matched} ${MATCH[c.basis][c.matched === 1 ? 0 : 1]}`;
  return c.capped ? `At least ${line}` : line;
}

/** Why a list that goes on has no next page: the depth, or a leg that ran short before it. */
const stoppedLine = (w: PageWindow) =>
  w.offset + w.limit >= w.depth
    ? "search reads no further, so narrow the query for more"
    : "end of what search read, so some may be missing";

/** The answer's `guidance`: how much this page is of what there is. Numbers and fixed words only. */
export function pagingGuidance(o: {
  readonly page: SearchPage;
  readonly window: PageWindow;
  readonly shown: number;
  /** The list goes on, read or not (`truncated.fused`). */
  readonly more: boolean;
  readonly count?: SearchCount;
  /** The app declared filters, so the line may suggest one. */
  readonly filters: boolean;
}): string {
  const { page, window, shown, count } = o;
  const parts = count ? [countLine(count)] : [];
  // The vector and any-word legs also return records the count leaves out.
  const beyond = count && !count.capped && page.offset + shown > count.matched;
  parts.push(
    shown === 0 ? "none shown" : `${shown} shown${beyond ? ", near matches included" : ""}`,
  );
  if (page.nextOffset !== null) {
    // Near the depth the same limit would be refused, so name the one that fits.
    const left = window.depth - page.nextOffset;
    const fits = left < window.limit ? ` with limit ${left}` : "";
    parts.push(`pass offset ${page.nextOffset}${fits} to read on`);
  } else parts.push(o.more ? stoppedLine(window) : "end of the list");
  const narrow = count?.capped
    ? ` Narrow ${o.filters ? "with a filter" : "the query"} before counting.`
    : "";
  return `${parts.join("; ")}.${narrow}`;
}
