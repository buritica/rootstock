/**
 * One retrieval leg's answer, the shape every leg reports in the result
 * envelope (target §6, §7): the items, whether a cap cut them, and for a
 * lexical leg which form ran. Legs are never merged into one score; fusion
 * (`reciprocalRankFusion`) is a separate, named list.
 */
import type { LexicalForm } from "./lexical.ts";

export interface Leg<T> {
  readonly items: readonly T[];
  /** A cap cut the list: more rows matched than `items` holds. */
  readonly truncated: boolean;
  /** Lexical legs only: `any` is the weaker signal. */
  readonly mode?: LexicalForm;
}

/**
 * Rows fetched with `limit + 1` cut back to `limit`, with `truncated` true
 * when the extra row came back. The one-row probe is how a leg knows a cap
 * cut it without a count query.
 */
export function cutLeg<T>(rows: readonly T[], limit: number): { items: T[]; truncated: boolean } {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`rootstock cutLeg: limit must be a non-negative integer, got ${limit}`);
  }
  return { items: rows.slice(0, limit), truncated: rows.length > limit };
}
