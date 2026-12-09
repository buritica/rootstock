import type { Sql } from "../db/index.ts";
import { perSlice, q } from "../internal/slice.ts";
import { guarded, RootstockQueueError } from "./errors.ts";
import { type Emit, emitter, type QueueHooks } from "./events.ts";
import { jsonValue, refuse, text } from "./input.ts";
import { assertCursorTable, type CursorTable } from "./slice.ts";
import { type CursorStatements, cursorStatements } from "./statements.ts";

/** A string for a text table; any JSON value for a jsonb table. */
export type CursorValue = unknown;

/** The table's statements, after the brand check, built once per table. */
const statementsOf = perSlice(
  assertCursorTable,
  (t: CursorTable): CursorStatements => cursorStatements(t.table, t.value),
);

/** The value as the text bound to `$2`: the string itself, or its JSON. */
function bound(emit: Emit, t: CursorTable, value: CursorValue): string {
  if (t.value === "text") {
    return text(emit, value, t.maxValueChars, "cursor value", "cursor_value_invalid");
  }
  // The payload walk's rules, strict: a value JSON.stringify would drop,
  // rewrite (NaN as null, a Map as {}) or the server would reject (NUL, a lone
  // surrogate: 22P05, 22P02) refuses before any I/O.
  const json = JSON.stringify(
    jsonValue(value, true, () => {
      throw refuse(emit, "cursor_value_invalid", "cursor value must be a JSON value");
    }),
  );
  if (json.length > t.maxValueChars) {
    throw refuse(
      emit,
      "cursor_value_invalid",
      `cursor value is ${json.length} characters, over the ${t.maxValueChars} cap`,
      { size: json.length },
    );
  }
  return json;
}

const read = (t: CursorTable, v: unknown): CursorValue =>
  t.value === "text" ? String(v) : JSON.parse(String(v));

/** K1. The cursor's value, or undefined when it has none. */
export async function getCursor(
  sql: Sql,
  t: CursorTable,
  name: string,
  hooks?: QueueHooks,
): Promise<CursorValue | undefined> {
  const st = statementsOf("getCursor", t);
  const emit = emitter(hooks);
  const n = text(emit, name, t.maxNameChars, "cursor name", "cursor_name_invalid");
  const [row] = await guarded(t.table, () => sql.unsafe(st.get, [n]));
  const value = row === undefined || row.value === null ? undefined : read(t, row.value);
  emit({ type: "queue.cursor_read", name: n, value: value ?? null });
  return value;
}

/** K2. Writes the cursor and reports what it moved from. */
export async function setCursor(
  sql: Sql,
  t: CursorTable,
  name: string,
  value: CursorValue,
  hooks?: QueueHooks,
): Promise<void> {
  const st = statementsOf("setCursor", t);
  const emit = emitter(hooks);
  const n = text(emit, name, t.maxNameChars, "cursor name", "cursor_name_invalid");
  const v = bound(emit, t, value);
  const [row] = await guarded(t.table, () => sql.unsafe(st.set, [n, v]));
  const previous = row?.previous;
  emit({
    type: "queue.cursor_written",
    name: n,
    from: previous === null || previous === undefined ? null : read(t, previous),
    to: value,
  });
}

/**
 * K3. Inserts the cursor with `initial` the first time; afterwards only moves
 * its `updated_at`, never its value. A pulse: it emits no event.
 */
export async function touchCursor(
  sql: Sql,
  t: CursorTable,
  name: string,
  initial: CursorValue,
): Promise<void> {
  const st = statementsOf("touchCursor", t);
  const emit = emitter(undefined);
  const n = text(emit, name, t.maxNameChars, "cursor name", "cursor_name_invalid");
  const v = bound(emit, t, initial);
  await guarded(t.table, () => sql.unsafe(st.touch, [n, v]));
}

/** One cursor to import. */
export interface CursorEntry {
  readonly name: string;
  readonly value: CursorValue;
}

/** `importCursors`'s options. */
export interface ImportCursorsOptions {
  /** A name that already has a cursor takes the imported value. Default false. */
  overwrite?: boolean;
}

/** What `importCursors` did, by name count. */
export interface ImportCursorsResult {
  /** Names that had no cursor. */
  inserted: number;
  /** Names that had one and kept it (no `overwrite`). */
  kept: number;
  /** Names that had one and took the imported value (`overwrite`). */
  overwritten: number;
}

/**
 * K4. Imports cursors kept elsewhere (an app's own table, before it adopted
 * this one) in one statement, so all land or none do. A name that already
 * has a cursor keeps it unless `overwrite`. Every entry is checked as
 * `setCursor` checks it, and a name given twice refuses, all before any I/O.
 * Each inserted or overwritten cursor emits `queue.cursor_written`, in entry
 * order; a kept one emits nothing. Rows are written in name order, so
 * overlapping imports lock the same names in the same order.
 *
 * Under READ COMMITTED, a concurrent `setCursor` on an imported name makes
 * `overwrite`'s reporting best-effort: `previous` (the event's `from`) reads
 * the statement's snapshot, so it can miss a value committed after the
 * snapshot (and a name inserted concurrently can count as `inserted` rather
 * than `overwritten`). The write itself is correct: the imported value wins.
 */
export async function importCursors(
  sql: Sql,
  t: CursorTable,
  entries: readonly CursorEntry[],
  opts: ImportCursorsOptions = {},
  hooks?: QueueHooks,
): Promise<ImportCursorsResult> {
  const st = statementsOf("importCursors", t);
  const emit = emitter(hooks);
  if (!Array.isArray(entries)) {
    // A malformed call, not a bad cursor name: no refusal reason fits, as for `overwrite`.
    throw new RootstockQueueError(
      "ERR_ROOTSTOCK_QUEUE_INPUT",
      `importCursors(): entries must be an array of { name, value } — got ${q(entries)}`,
    );
  }
  const overwrite = opts?.overwrite;
  if (overwrite !== undefined && typeof overwrite !== "boolean") {
    throw new RootstockQueueError(
      "ERR_ROOTSTOCK_QUEUE_INPUT",
      `importCursors(): overwrite must be a boolean when given — got ${q(overwrite)}`,
    );
  }
  /** `value` is bound as text; `given` is the entry's own value, for the event. */
  const rows: { name: string; value: string; given: CursorValue }[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const n = text(emit, e?.name, t.maxNameChars, "cursor name", "cursor_name_invalid");
    if (seen.has(n)) {
      throw refuse(emit, "cursor_name_invalid", `cursor name ${q(n)} is given twice`);
    }
    seen.add(n);
    rows.push({ name: n, value: bound(emit, t, e.value), given: e.value });
  }
  if (rows.length === 0) return { inserted: 0, kept: 0, overwritten: 0 };
  const statement = overwrite === true ? st.importOverwrite : st.importKeep;
  // Bound in name order (code units), not entry order: the insert takes each
  // row's lock in array order, so two overlapping imports given the same names
  // in different orders would otherwise lock them crosswise and deadlock (40P01).
  const ordered = [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const payload = JSON.stringify(ordered, ["name", "value"]);
  const written = await guarded(t.table, () => sql.unsafe(statement, [payload]));
  const byName = new Map(written.map((r) => [String(r.name), r]));
  let inserted = 0;
  // In entry order, whatever order the server returned the rows in.
  for (const { name, given } of rows) {
    const row = byName.get(name);
    if (row === undefined) continue;
    // A null `previous` is an insert (statements.ts: no write stores a null value).
    const fresh = row.previous === null || row.previous === undefined;
    if (fresh) inserted += 1;
    emit({
      type: "queue.cursor_written",
      name,
      from: fresh ? null : read(t, row.previous),
      to: given,
    });
  }
  return {
    inserted,
    kept: rows.length - written.length,
    overwritten: written.length - inserted,
  };
}
