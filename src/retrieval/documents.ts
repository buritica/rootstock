/**
 * Whole-document reads: a window of each document's text by key, and the
 * policy that decides which documents a search hands back in full.
 *
 * A long answer is better served by reading the document than by a 300
 * character passage when the document is short, and by reading the top of the
 * ranking when it is not. {@link documentText} reads a window of any table's
 * text column (the app names the table, key and body), so an app on its own
 * tables uses it as written; {@link pickDocuments} is the pure policy over the
 * rows it returns.
 *
 * Offsets and lengths count characters as Postgres `length()` and `substr()`
 * do (code points), never UTF-16 units, so a window never splits a character.
 */
import { type Fragment, sql, type Trusted, trusted } from "./fragment.ts";

export interface DocumentTextInput {
  /** What follows `FROM`, joins included, such as sql`${ident("g.entities")} e`. */
  readonly from: Fragment;
  /** The key column, such as sql`e.id`. Compared with each key cast to `keyType`. */
  readonly key: Fragment;
  /** The key column's type (`uuid`, `text`, `bigint`...): each bound key is cast to it. */
  readonly keyType: string;
  /** The text column, such as sql`e.body`. A null body reads as an empty document. */
  readonly body: Fragment;
  /** Predicates, ANDed, such as sql`e.archived_at IS NULL`. Neither `AND` nor `WHERE` first. */
  readonly where?: Fragment;
  /** The documents to read, in the order the rows come back. Duplicates are read once. */
  readonly keys: readonly (string | number | bigint)[];
  /** The first character of the window, from 0. Default 0. */
  readonly offset?: number;
  /** The window's size in characters. */
  readonly maxChars: number;
  /**
   * Read text only for the first `firstN` keys and for documents of at most
   * `wholeBelowChars` characters; every other row comes back with its length
   * and a null text, so a search pays only for the documents it hands back.
   * Default: every row's text.
   */
  readonly only?: { readonly firstN: number; readonly wholeBelowChars: number };
}

/** One row of {@link documentText}. Columns `key` (as text), `length` and `text`. */
export interface DocumentTextRow {
  readonly key: string;
  /** The whole document's length in characters. */
  readonly length: number;
  /** The window, or null when `only` left it out. */
  readonly text: string | null;
}

const KEY_TYPE = /^[a-z][a-z0-9_]*( [a-z][a-z0-9_]*)?$/;

/** A key column's type as cast text, after a shape check. */
export function checkKeyType(keyType: string): Trusted {
  if (!KEY_TYPE.test(keyType))
    throw new Error(`rootstock retrieval: keyType ${JSON.stringify(keyType)}`);
  return trusted(keyType);
}

const count = (name: string, n: number, min: number) => {
  if (!Number.isInteger(n) || n < min)
    throw new Error(`rootstock documents: ${name} must be an integer >= ${min}, got ${n}`);
};

/**
 * `SELECT key::text AS key, length, text FROM <from> JOIN (the keys) ...
 * ORDER BY the keys' order`: one row per key that matched a row of `from`
 * (and `where`), with a window of `maxChars` characters from `offset`.
 */
export function documentText(input: DocumentTextInput): Fragment {
  const cast = checkKeyType(input.keyType);
  const offset = input.offset ?? 0;
  count("offset", offset, 0);
  count("maxChars", input.maxChars, 1);
  const keys = [...new Set(input.keys.map(String))];
  const len = sql`coalesce(length(${input.body}), 0)`;
  const window = sql`substr(coalesce(${input.body}, ''), ${offset + 1}::int, ${input.maxChars}::int)`;
  let text = window;
  if (input.only) {
    count("only.firstN", input.only.firstN, 0);
    count("only.wholeBelowChars", input.only.wholeBelowChars, 0);
    text = sql`CASE WHEN k.ord <= ${input.only.firstN}::int OR ${len} <= ${input.only.wholeBelowChars}::int THEN ${window} END`;
  }
  const where = input.where ? sql` AND (${input.where})` : sql``;
  return sql`WITH k AS (
  SELECT value AS key, ordinality AS ord
    FROM jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb) WITH ORDINALITY
)
SELECT k.key, ${len}::int AS length, ${text} AS text
  FROM ${input.from}
  JOIN k ON ${input.key} = k.key::${cast}${where}
 ORDER BY k.ord`;
}

/** Characters (code points) in `s`, as Postgres `length()` counts them. */
export function charLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

export interface DocumentPolicy {
  /** A document of at most this many characters comes back whole wherever it ranks. */
  readonly wholeBelowChars: number;
  /** The first N documents of the ranking come back too, the first `maxChars` of a long one. Default 0. */
  readonly fullTopN?: number;
  /** Characters across all documents in one answer; the ranking is read in order until the next one does not fit. Default none. */
  readonly budgetChars?: number;
}

export interface PickedDocument {
  readonly key: string;
  readonly text: string;
  readonly length: number;
  /** The text is the whole document. */
  readonly whole: boolean;
  /** Where the next window starts, for a paged read; null when the text reaches the end. */
  readonly nextOffset: number | null;
}

/**
 * The documents a search hands back, in rank order: rows from
 * {@link documentText} (read from offset 0 with `only` set from the same
 * policy) with a text are kept until the budget runs out. `cut` says the
 * budget left out a document that qualified.
 */
export function pickDocuments(
  rows: readonly DocumentTextRow[],
  policy: DocumentPolicy,
): { documents: PickedDocument[]; cut: boolean } {
  const documents: PickedDocument[] = [];
  let used = 0;
  for (const r of rows) {
    if (r.text === null || r.length === 0) continue;
    const n = charLength(r.text);
    if (policy.budgetChars !== undefined && used + n > policy.budgetChars)
      return { documents, cut: true };
    used += n;
    const whole = n >= r.length;
    documents.push({
      key: r.key,
      text: r.text,
      length: r.length,
      whole,
      nextOffset: whole ? null : n,
    });
  }
  return { documents, cut: false };
}

/** The page fields of a window read from `offset`: its size and where the next one starts. */
export function pageOf(
  row: Pick<DocumentTextRow, "length" | "text">,
  offset: number,
): { offset: number; chars: number; length: number; nextOffset: number | null } {
  const chars = row.text === null ? 0 : charLength(row.text);
  const end = offset + chars;
  return { offset, chars, length: row.length, nextOffset: end < row.length ? end : null };
}

/** Checks a {@link DocumentPolicy} against the window it reads with. */
export function checkDocumentPolicy(policy: DocumentPolicy, maxChars: number): void {
  count("wholeBelowChars", policy.wholeBelowChars, 0);
  count("fullTopN", policy.fullTopN ?? 0, 0);
  if (policy.budgetChars !== undefined) count("budgetChars", policy.budgetChars, 1);
  if (policy.wholeBelowChars > maxChars)
    throw new Error(
      `rootstock documents: wholeBelowChars (${policy.wholeBelowChars}) is larger than the window (${maxChars}), so a "whole" document would be cut`,
    );
}
