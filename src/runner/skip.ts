import type { PullDoc, PullRef } from "./types.ts";

/** "Set" means a non-empty string (F17). */
const hasHash = (h: unknown): h is string => typeof h === "string" && h !== "";

/** P7.3: the listing's hash matches the stored one, so the ref is skipped before any fetch. */
export const skipBeforeFetch = (ref: PullRef, known: ReadonlyMap<string, string | null>): boolean =>
  hasHash(ref.contentHash) && known.get(ref.externalId) === ref.contentHash;

/** P7.5 g: only the fetch knew the hash, and it matches the stored one. */
export const unchangedAfterFetch = (
  ref: PullRef,
  doc: PullDoc,
  known: ReadonlyMap<string, string | null>,
): boolean =>
  !hasHash(ref.contentHash) &&
  hasHash(doc.contentHash) &&
  known.get(doc.externalId) === doc.contentHash;
