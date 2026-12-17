import { stableJson } from "../graph/sql.ts";
import { sha256Hex } from "../hash/index.ts";

/**
 * One record as a connector delivers it. `contentHash` follows the
 * connector's declared `HashRule`: under `fieldsV1` it is `contentHashOf`
 * over everything the mapping may read (title, body, url, updatedAt, meta),
 * so a change to any of them is a change, never a skip; `bodySha256V1`
 * covers the body only; an `opaque` rule is the source's own version stamp.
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
 * `{}`). It is the `fieldsV1` rule: it covers everything a mapping may
 * read. The push door always requires it and refuses a record whose hash
 * does not match; the pull door checks a doc by its connector's `HashRule`
 * (this one under `fieldsV1`, the body hash under `bodySha256V1`, nothing
 * under an `opaque` rule).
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
