// Guarded writes (contract §5, G1 and G2). The stamp written always describes
// the exact input the vector was built from, and a write whose source moved
// (hash or liveness) before its statement began is refused. A source update
// committing after the statement's snapshot is not seen; the stamp still
// describes the vector, so the next census finds it as drift.

import { pgCode, type Transactor, type TxSql } from "../db/index.ts";
import { isRecord, own, quoteIdentifier } from "../internal/slice.ts";
import { refusals } from "./errors.ts";
import { type EmbedEvent, type Emit, emitter } from "./events.ts";
import { col, emptyStamp, keyMatch, literal, sourceKey, tableSql, V, W } from "./predicate.ts";
import type { EmbedSlice, Scalar, VectorTable } from "./slice.ts";
import { vectorTable } from "./slice.ts";
import { checkVector, vectorText } from "./vector.ts";

/** `hash` is the stamp written. */
export type WriteGuard =
  /** The expected hash, re-evaluated in the write statement, still equals `hash`. */
  | { kind: "expression"; hash: string }
  /** The set's anchor stamp is still `prior` (set tables with atomic: true only). */
  | { kind: "priorStamp"; hash: string; prior: string | null }
  /** The source row still qualifies; no stamp check. Sound only where a key's text never changes. */
  | { kind: "exists"; hash: string };

export interface SetRow {
  vector: readonly number[];
  columns?: Readonly<Record<string, Scalar>>;
}

export interface ReplaceSetInput {
  key: readonly Scalar[];
  guard: WriteGuard;
  /** Index i is written as i; empty = the guarded delete only. */
  rows: readonly SetRow[];
  /** Required when the table has a chunking column: the slice's chunking or null. */
  chunking?: string | null;
  /** atomic only: runs after a landed write, in the same transaction. */
  after?: (tx: TxSql) => Promise<void>;
}

export interface WriteResult {
  landed: boolean;
  deleted: number;
  written: number;
  /** A unique violation (23505) refused the write; never thrown. A foreign-key violation (23503, the source row deleted mid-write) is a plain refusal. */
  conflict?: boolean;
  /** guardedUpsertRow's update: true when the key has no vector row, false when the guard refused. */
  missing?: boolean;
}

export interface UpsertRowInput {
  key: readonly Scalar[];
  guard: Exclude<WriteGuard, { kind: "priorStamp" }>;
  vector: readonly number[];
  columns?: Readonly<Record<string, Scalar>>;
  onMissing: "insert" | "update";
}

type Opts = { onEvent?: (e: EmbedEvent) => void };

/**
 * One statement's text and parameters; every placeholder carries its cast.
 * Every value binds as text and Postgres casts it (`$n::text::<cast>`), so no
 * driver applies its own serializer for the target type (postgres.js would
 * JSON.stringify a jsonb string and run a timestamptz through Date).
 */
export class Statement {
  readonly params: (string | null)[] = [];
  /** `$n::text::<cast>` binding `value` as its text (`$n::text` for a text cast). */
  bind(value: Scalar, cast: string): string {
    this.params.push(value === null ? null : String(value));
    const n = `$${this.params.length}::text`;
    return cast === "text" ? n : `${n}::${cast}`;
  }
}

function isScalar(v: unknown): v is Scalar {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    typeof v === "bigint" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/** `sk1 = $a AND … AND (<live>)`: the source row of this key, if it qualifies. */
export function sourceRow(s: Statement, t: VectorTable, key: readonly Scalar[]): string {
  const sk = sourceKey(t);
  const eq = t.source.keyTypes.map((type, i) => `${sk[i]} = ${s.bind(key[i] as Scalar, type)}`);
  return `${eq.join(" AND ")} AND (${t.source.live})`;
}

/** `<alias>.k1 = $a AND …`: the vector rows of this key. */
export function vectorKey(
  s: Statement,
  t: VectorTable,
  alias: string,
  key: readonly Scalar[],
): string {
  return t.key
    .map((k, i) => `${col(alias, k)} = ${s.bind(key[i] as Scalar, t.source.keyTypes[i] as string)}`)
    .join(" AND ");
}

/** The guard's condition after `sourceRow` ("" for exists). */
function guardSql(
  s: Statement,
  slice: EmbedSlice,
  t: VectorTable,
  guard: WriteGuard,
  key: readonly Scalar[],
): string {
  if (guard.kind === "exists") return "";
  if (guard.kind === "expression") {
    return ` AND (${t.expectedHash as string}) = ${s.bind(guard.hash, "text")}`;
  }
  return ` AND ${anchorStamp(s, slice, t, key)} IS NOT DISTINCT FROM ${s.bind(guard.prior, "text")}`;
}

/**
 * A set's anchor stamp, as a priorStamp guard compares it: the current
 * model's index-0 row's hash, else the empty-set stamp (or NULL). Evaluated
 * with the source row in scope.
 */
export function anchorStamp(
  s: Statement,
  slice: EmbedSlice,
  t: VectorTable,
  key: readonly Scalar[],
): string {
  const set = t.set as NonNullable<VectorTable["set"]>;
  const anchor = `(SELECT ${col(W, t.stamps.hash)} FROM ${tableSql(t)} ${W} WHERE ${vectorKey(s, t, W, key)} AND ${col(W, t.stamps.model)} = ${literal(slice.model)} AND ${col(W, set.index)} = 0)`;
  return `COALESCE(${anchor}, ${emptyStamp(t) ?? "NULL"})`;
}

/** `type(dims)`, the vector cast. */
function vectorCast(t: VectorTable): string {
  return `${t.vector.type}(${t.vector.dims})`;
}

const q = quoteIdentifier;

// --- input checks, before any statement ---------------------------------------

function checkKey(call: string, t: VectorTable, key: unknown): readonly Scalar[] {
  if (!Array.isArray(key) || key.length !== t.key.length || !key.every(isScalar)) {
    throw refusals.input(
      call,
      t.name,
      "key",
      `an array of ${t.key.length} scalar value(s), one per key column (${t.key.join(", ")})`,
      // Never the values (contract §8): a key is a real id.
      Array.isArray(key) ? `${key.length} value(s)` : typeof key,
    );
  }
  t.source.keyTypes.forEach((type, i) => {
    const v = key[i];
    if (INTEGER_TYPES.has(type) && typeof v === "number" && !Number.isSafeInteger(v)) {
      throw refusals.input(
        call,
        t.name,
        `key[${i}]`,
        `a safe integer or a bigint for key type ${type}`,
        "a non-integer or unsafe number",
      );
    }
  });
  return key;
}

/** Key types a number binds to as its decimal text, which must be an integer. */
const INTEGER_TYPES: ReadonlySet<string> = new Set(["int", "integer", "bigint", "smallint"]);

function checkGuard(call: string, t: VectorTable, guard: unknown, allowPrior: boolean): WriteGuard {
  const kinds = allowPrior ? ["expression", "priorStamp", "exists"] : ["expression", "exists"];
  const kind = isRecord(guard) ? own(guard, "kind") : undefined;
  if (!isRecord(guard) || typeof kind !== "string" || !kinds.includes(kind)) {
    throw refusals.input(call, t.name, "guard.kind", kinds.map((k) => `"${k}"`).join(" or "), kind);
  }
  const hash = own(guard, "hash");
  if (typeof hash !== "string") throw refusals.input(call, t.name, "guard.hash", "a string", hash);
  if (kind === "expression" && t.expectedHash === null) {
    const others = t.set?.atomic === true ? '"priorStamp" or "exists"' : '"exists"';
    throw refusals.input(
      call,
      t.name,
      "guard.kind",
      `${others} on a table without an expectedHash`,
      kind,
    );
  }
  if (kind === "priorStamp") {
    if (t.set?.atomic !== true) {
      throw refusals.input(
        call,
        t.name,
        "guard.kind",
        "a guard other than priorStamp on a table whose set is not atomic",
        kind,
      );
    }
    const prior = own(guard, "prior");
    if (prior !== null && typeof prior !== "string") {
      throw refusals.input(call, t.name, "guard.prior", "a string or null", prior);
    }
    return { kind, hash, prior };
  }
  return { kind: kind as "expression" | "exists", hash };
}

/** Refuses unless `columns` names exactly `declared`' columns, each a scalar. */
function checkColumns(
  call: string,
  t: VectorTable,
  field: string,
  columns: unknown,
  declared: Readonly<Record<string, string>>,
): Readonly<Record<string, Scalar>> {
  const want = Object.keys(declared);
  const got = columns === undefined ? {} : columns;
  const names = isRecord(got) ? Object.keys(got) : null;
  const same =
    names !== null &&
    names.length === want.length &&
    want.every((c) => names.includes(c) && isScalar((got as Record<string, unknown>)[c]));
  if (!same) {
    throw refusals.input(
      call,
      t.name,
      field,
      want.length === 0
        ? "absent or {} (the table declares no columns)"
        : `an object of scalars with exactly the columns ${want.join(", ")}`,
      // The names only, never a value (contract §8).
      names ?? typeof got,
    );
  }
  return got as Readonly<Record<string, Scalar>>;
}

function refusedEvent(emit: Emit, t: VectorTable, guard: WriteGuard, conflict: boolean): void {
  emit({ name: "embed.guard_refused", table: t.name, guard: guard.kind, conflict });
}

/**
 * A write error that is the guard's answer, not a failure: a unique violation
 * (23505) is a conflict; a foreign-key violation (23503) means the source row
 * a vector row references was deleted after the statement's snapshot (a
 * concurrent rechunk), so the source moved. Anything else is null.
 */
function guardAnswer(err: unknown): "conflict" | "gone" | null {
  const code = pgCode(err);
  if (code === "23505") return "conflict";
  if (code === "23503") return "gone";
  return null;
}

/** The refused result for a guard answer, after its event. */
function answered(
  emit: Emit,
  t: VectorTable,
  guard: WriteGuard,
  answer: "conflict" | "gone",
  deleted: number,
): WriteResult {
  refusedEvent(emit, t, guard, answer === "conflict");
  return answer === "conflict"
    ? { landed: false, deleted, written: 0, conflict: true }
    : { landed: false, deleted, written: 0 };
}

// --- guardedReplaceSet ----------------------------------------------------------

const REPLACE = "guardedReplaceSet";

/** Thrown inside an atomic write's transaction to roll it back; never escapes. */
class Refused {}

type VectorSet = NonNullable<VectorTable["set"]>;
type After = NonNullable<ReplaceSetInput["after"]>;
type Sql = { text: string; params: (string | null)[] };

/** A replace-set call's input, checked in the order a refusal names it. */
interface ReplacePlan {
  table: VectorTable;
  set: VectorSet;
  rows: readonly unknown[];
  vectors: readonly (readonly number[])[];
  key: readonly Scalar[];
  columns: readonly Readonly<Record<string, Scalar>>[];
  after: After | undefined;
  guard: WriteGuard;
  /** The chunking stamp to write; null when absent or on a table without the column. */
  chunking: string | null;
}

/** Refuses a chunking stamp the table cannot hold, or one other than the slice's. */
function checkChunking(slice: EmbedSlice, table: VectorTable, chunking: unknown): string | null {
  if (table.stamps.chunking === null) {
    if (chunking !== undefined && chunking !== null) {
      throw refusals.input(
        REPLACE,
        table.name,
        "chunking",
        "absent on a table without a chunking column",
        chunking,
      );
    }
    return null;
  }
  if (chunking !== null && chunking !== slice.chunking) {
    throw refusals.input(
      REPLACE,
      table.name,
      "chunking",
      `the slice's chunking (${String(slice.chunking)}) or null`,
      chunking,
    );
  }
  return (chunking ?? null) as string | null;
}

function checkReplaceInput(slice: EmbedSlice, name: string, input: unknown): ReplacePlan {
  const table = vectorTable(REPLACE, slice, name);
  const set = table.set;
  if (set === null) throw refusals.input(REPLACE, table.name, "name", "a set table", name);
  if (!isRecord(input)) throw refusals.input(REPLACE, table.name, "input", "an object", input);
  const rows = own(input, "rows");
  if (!Array.isArray(rows)) throw refusals.input(REPLACE, table.name, "rows", "an array", rows);
  const vectors = rows.map((r: unknown, i) =>
    checkVector(REPLACE, `rows[${i}].vector`, table, i, isRecord(r) ? own(r, "vector") : undefined),
  );
  const key = checkKey(REPLACE, table, own(input, "key"));
  const columns = rows.map((r: Record<string, unknown>, i) =>
    checkColumns(REPLACE, table, `rows[${i}].columns`, own(r, "columns"), set.columns),
  );
  const after = own(input, "after");
  if (after !== undefined && (typeof after !== "function" || !set.atomic)) {
    throw refusals.input(
      REPLACE,
      table.name,
      "after",
      set.atomic ? "a function" : "absent on a table whose set is not atomic",
      typeof after,
    );
  }
  const guard = checkGuard(REPLACE, table, own(input, "guard"), true);
  const chunking = checkChunking(slice, table, own(input, "chunking"));
  return {
    table,
    set,
    rows,
    vectors,
    key,
    columns,
    after: after as After | undefined,
    guard,
    chunking,
  };
}

function statement(build: (s: Statement) => string): Sql {
  const s = new Statement();
  return { text: build(s), params: s.params };
}

/** The guarded insert of every row, or null when the set is empty. */
function replaceInsert(slice: EmbedSlice, plan: ReplacePlan): Sql | null {
  const { table, set, rows, vectors, key, columns, guard, chunking } = plan;
  if (rows.length === 0) return null;
  // In an atomic write the delete has already removed the anchor row this
  // transaction compares, so a priorStamp guard is held by the probe (under
  // the advisory lock) and the delete, and the insert re-checks the source.
  const insertGuard = guard.kind === "priorStamp" ? null : guard;
  const setCols = Object.keys(set.columns);
  const hasChunking = table.stamps.chunking !== null;
  return statement((s) => {
    const target = [
      ...table.key,
      table.stamps.model,
      table.stamps.hash,
      ...(hasChunking ? [table.stamps.chunking as string] : []),
      set.index,
      ...(set.parts === null ? [] : [set.parts]),
      table.vector.column,
      ...setCols,
      ...table.refreshOnWrite,
    ].map(q);
    const values = [
      ...sourceKey(table),
      literal(slice.model),
      s.bind(guard.hash, "text"),
      ...(hasChunking ? [s.bind(chunking, "text")] : []),
      `${W}."i"`,
      ...(set.parts === null ? [] : [String(rows.length)]),
      `${W}."vec"::${vectorCast(table)}`,
      ...setCols.map((_, j) => `${W}."c${j}"`),
      ...table.refreshOnWrite.map(() => "now()"),
    ];
    const tuples = vectors.map((vec, i) => {
      const cells = [
        s.bind(i, "int"),
        s.bind(vectorText(vec), "text"),
        ...setCols.map((c) =>
          s.bind((columns[i] as Record<string, Scalar>)[c] as Scalar, set.columns[c] as string),
        ),
      ];
      return `(${cells.join(", ")})`;
    });
    const aliases = [`"i"`, `"vec"`, ...setCols.map((_, j) => `"c${j}"`)];
    const where = `${sourceRow(s, table, key)}${insertGuard === null ? "" : guardSql(s, slice, table, insertGuard, key)}`;
    return `INSERT INTO ${tableSql(table)} (${target.join(", ")}) SELECT ${values.join(", ")} FROM ${table.source.from} CROSS JOIN (VALUES ${tuples.join(", ")}) AS ${W}(${aliases.join(", ")}) WHERE ${where} RETURNING 1`;
  });
}

/** The probe, the guarded delete and the guarded insert of one replace. */
function replaceStatements(slice: EmbedSlice, plan: ReplacePlan) {
  const { table, set, key, guard } = plan;
  const probe = statement(
    (s) =>
      `SELECT 1 FROM ${table.source.from} WHERE ${sourceRow(s, table, key)}${guardSql(s, slice, table, guard, key)}`,
  );
  const del = statement((s) => {
    const modelOnly = set.deleteAllModels
      ? ""
      : ` AND ${col(V, table.stamps.model)} = ${literal(slice.model)}`;
    return `DELETE FROM ${tableSql(table)} ${V} USING ${table.source.from} WHERE ${keyMatch(V, table, sourceKey(table))} AND ${sourceRow(s, table, key)}${guardSql(s, slice, table, guard, key)}${modelOnly} RETURNING 1`;
  });
  return { probe, del, ins: replaceInsert(slice, plan) };
}

type ReplaceStatements = ReturnType<typeof replaceStatements>;

/** The atomic write's transaction body; throws `refused` to roll back on a refusal. */
async function atomicReplace(
  tx: TxSql,
  plan: ReplacePlan,
  sql: ReplaceStatements,
  refused: Refused,
  onAfter: () => void,
): Promise<WriteResult> {
  const { table, key, guard, rows, after } = plan;
  const { probe, del, ins } = sql;
  // The probe-then-write below is a compare-and-swap only under READ
  // COMMITTED (each statement sees what committed before it), and only
  // if every atomic writer of the key, whatever its guard, holds the lock.
  await tx.unsafe("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
  const lockKey = `${table.table.schema}.${table.table.name}:${key.map((k) => String(k)).join(":")}`;
  await tx.unsafe("SELECT pg_advisory_xact_lock(hashtext($1::text))", [lockKey]);
  if (ins === null || guard.kind === "priorStamp") {
    if ((await tx.unsafe(probe.text, probe.params)).length === 0) throw refused;
  }
  const deleted = (await tx.unsafe(del.text, del.params)).length;
  let written = 0;
  if (ins !== null) {
    written = (await tx.unsafe(ins.text, ins.params)).length;
    if (written === 0) throw refused;
    if (written !== rows.length) throw refusals.partial(table.name, written, rows.length);
  }
  if (after !== undefined) {
    onAfter();
    await after(tx);
  }
  return { landed: true, deleted, written };
}

async function replaceAtomic(
  t: Transactor,
  plan: ReplacePlan,
  sql: ReplaceStatements,
  emit: Emit,
): Promise<WriteResult> {
  const { table, guard } = plan;
  const refused = new Refused();
  let afterStarted = false;
  try {
    return await t.begin((tx) =>
      atomicReplace(tx, plan, sql, refused, () => {
        afterStarted = true;
      }),
    );
  } catch (err) {
    if (err === refused) {
      refusedEvent(emit, table, guard, false);
      return { landed: false, deleted: 0, written: 0 };
    }
    const answer = afterStarted ? null : guardAnswer(err);
    if (answer !== null) return answered(emit, table, guard, answer, 0);
    throw err;
  }
}

/** Two autocommits: the delete stands whatever the insert does. */
async function replaceAutocommit(
  t: Transactor,
  plan: ReplacePlan,
  sql: ReplaceStatements,
  emit: Emit,
): Promise<WriteResult> {
  const { table, guard, rows } = plan;
  const { probe, del, ins } = sql;
  if (ins === null && (await t.sql.unsafe(probe.text, probe.params)).length === 0) {
    refusedEvent(emit, table, guard, false);
    return { landed: false, deleted: 0, written: 0 };
  }
  const deleted = (await t.sql.unsafe(del.text, del.params)).length;
  if (ins === null) return { landed: true, deleted, written: 0 };
  let written: number;
  try {
    written = (await t.sql.unsafe(ins.text, ins.params)).length;
  } catch (err) {
    const answer = guardAnswer(err);
    if (answer === null) throw err;
    return answered(emit, table, guard, answer, deleted);
  }
  if (written === 0) {
    refusedEvent(emit, table, guard, false);
    return { landed: false, deleted, written: 0 };
  }
  if (written !== rows.length) throw refusals.partial(table.name, written, rows.length);
  return { landed: true, deleted, written };
}

/**
 * Replaces the set of one key on a set table (G1, G2): a guarded delete of
 * its rows, then a guarded insert of `rows`. Atomic sets run both in one
 * READ COMMITTED transaction that first takes a transaction advisory lock on
 * the key, whatever the guard, and roll back on refusal; non-atomic sets
 * autocommit the delete, then the insert, so a refused insert leaves the
 * delete committed. A unique
 * violation returns `conflict: true`; a partial insert throws PARTIAL. The
 * insert binds 2 + set.columns parameters per row, and Postgres caps one
 * statement at 65 535, so a set past about 20 000 rows fails in the driver.
 */
export async function guardedReplaceSet(
  t: Transactor,
  slice: EmbedSlice,
  name: string,
  input: ReplaceSetInput,
  opts?: Opts,
): Promise<WriteResult> {
  const plan = checkReplaceInput(slice, name, input);
  const emit = emitter(opts?.onEvent);
  const sql = replaceStatements(slice, plan);
  return plan.set.atomic
    ? replaceAtomic(t, plan, sql, emit)
    : replaceAutocommit(t, plan, sql, emit);
}

// --- guardedUpsertRow -----------------------------------------------------------

const UPSERT = "guardedUpsertRow";

/**
 * Writes one key's vector on a single-row table in one autocommitted
 * statement (G1, G2). `insert` upserts on the slice's conflict key; `update`
 * changes an existing row only, and on zero rows reports `missing: true` when
 * the key has no vector row, `missing: false` when the guard refused.
 */
export async function guardedUpsertRow(
  t: Transactor,
  slice: EmbedSlice,
  name: string,
  input: UpsertRowInput,
  opts?: Opts,
): Promise<WriteResult> {
  const table = vectorTable(UPSERT, slice, name);
  if (table.set !== null)
    throw refusals.input(UPSERT, table.name, "name", "a single-row table", name);
  if (!isRecord(input)) throw refusals.input(UPSERT, table.name, "input", "an object", input);
  const vector = checkVector(UPSERT, "vector", table, 0, own(input, "vector"));
  const key = checkKey(UPSERT, table, own(input, "key"));
  const columns = checkColumns(UPSERT, table, "columns", own(input, "columns"), table.columns);
  const guard = checkGuard(UPSERT, table, own(input, "guard"), false);
  const onMissing = own(input, "onMissing");
  if (onMissing !== "insert" && onMissing !== "update") {
    throw refusals.input(UPSERT, table.name, "onMissing", '"insert" or "update"', onMissing);
  }
  const emit = emitter(opts?.onEvent);
  const T = tableSql(table);
  const model = literal(slice.model);
  const cols = Object.keys(table.columns);
  const s = new Statement();
  // A join table's row is its key under the current model.
  const modelOnly =
    table.modelMatch === "join" ? ` AND ${col(V, table.stamps.model)} = ${model}` : "";
  let text: string;
  if (onMissing === "insert") {
    const target = [
      ...table.key,
      table.stamps.model,
      table.stamps.hash,
      table.vector.column,
      ...cols,
      ...table.refreshOnWrite,
    ].map(q);
    const values = [
      ...sourceKey(table),
      model,
      s.bind(guard.hash, "text"),
      s.bind(vectorText(vector), vectorCast(table)),
      ...cols.map((c) => s.bind(columns[c] as Scalar, table.columns[c] as string)),
      ...table.refreshOnWrite.map(() => "now()"),
    ];
    const excluded = [table.stamps.model, table.stamps.hash, table.vector.column, ...cols].map(
      (c) => `${q(c)} = EXCLUDED.${q(c)}`,
    );
    const refresh = table.refreshOnWrite.map((c) => `${q(c)} = now()`);
    text = `INSERT INTO ${T} (${target.join(", ")}) SELECT ${values.join(", ")} FROM ${table.source.from} WHERE ${sourceRow(s, table, key)}${guardSql(s, slice, table, guard, key)} ON CONFLICT (${(table.conflict as readonly string[]).map(q).join(", ")}) DO UPDATE SET ${[...excluded, ...refresh].join(", ")} RETURNING 1`;
  } else {
    const sets = [
      `${q(table.stamps.model)} = ${model}`,
      `${q(table.stamps.hash)} = ${s.bind(guard.hash, "text")}`,
      `${q(table.vector.column)} = ${s.bind(vectorText(vector), vectorCast(table))}`,
      ...cols.map((c) => `${q(c)} = ${s.bind(columns[c] as Scalar, table.columns[c] as string)}`),
      ...table.refreshOnWrite.map((c) => `${q(c)} = now()`),
    ];
    text = `UPDATE ${T} ${V} SET ${sets.join(", ")} FROM ${table.source.from} WHERE ${keyMatch(V, table, sourceKey(table))} AND ${sourceRow(s, table, key)}${guardSql(s, slice, table, guard, key)}${modelOnly} RETURNING 1`;
  }
  let written: number;
  try {
    written = (await t.sql.unsafe(text, s.params)).length;
  } catch (err) {
    const answer = guardAnswer(err);
    if (answer === null) throw err;
    return answered(emit, table, guard, answer, 0);
  }
  if (written > 0) return { landed: true, deleted: 0, written };
  if (onMissing === "insert") {
    refusedEvent(emit, table, guard, false);
    return { landed: false, deleted: 0, written: 0 };
  }
  const m = new Statement();
  const found = await t.sql.unsafe(
    `SELECT 1 FROM ${T} ${V} WHERE ${vectorKey(m, table, V, key)}${modelOnly}`,
    m.params,
  );
  if (found.length === 0) return { landed: false, deleted: 0, written: 0, missing: true };
  refusedEvent(emit, table, guard, false);
  return { landed: false, deleted: 0, written: 0, missing: false };
}
