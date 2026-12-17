import { stableJson } from "../graph/sql.ts";
import { sha256Hex } from "../hash/index.ts";

/**
 * One record as a connector delivers it. `contentHash` is `contentHashOf` over
 * everything the mapping may read (title, body, url, meta), so a change to
 * any of them is a change, never a skip.
 */
export interface SourceRecord {
  readonly nativeId: string;
  readonly contentHash: string;
  readonly title: string;
  readonly body: string;
  readonly url: string | null;
  /** The source's own last-modified, ISO-8601, when it reports one. */
  readonly updatedAt: string | null;
  /** Structured fields the mapping may read (owner, labels). Never text to search. */
  readonly meta: Readonly<Record<string, unknown>>;
}

/** What `contentHashOf` covers: every field a mapping may read. */
export interface HashedFields {
  readonly title?: string | null;
  readonly body: string;
  readonly url?: string | null;
  readonly updatedAt?: string | null;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * The hash a holder or connector computes over a record: sha256, lowercase
 * hex, of the UTF-8 bytes of `JSON.stringify` over
 * `{body, meta, title, updatedAt, url}` with every object's keys sorted by
 * code unit (a missing title, url or updatedAt is null, a missing meta is
 * `{}`). Both doors skip on it and refuse a record whose hash does not
 * match, so it covers everything a mapping may read.
 */
export function contentHashOf(r: HashedFields): string {
  return sha256Hex(
    stableJson({
      title: r.title ?? null,
      body: r.body,
      url: r.url ?? null,
      updatedAt: r.updatedAt ?? null,
      meta: r.meta ?? {},
    }),
  );
}
