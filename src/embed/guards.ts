// Guards at run start (contract §6, G4): the database's vector column and
// hash function must agree with the code's model and dims before anything is
// written. Each is one read-only statement.

import type { Sql } from "../db/index.ts";
import { quoteTable } from "../internal/slice.ts";
import { type FunctionFields, refusals } from "./errors.ts";
import { type EmbedEvent, emitter } from "./events.ts";
import { type EmbedSlice, type VectorTable, vectorTable } from "./slice.ts";

type Opts = { onEvent?: (e: EmbedEvent) => void };

/**
 * Refuses COLUMN unless the vector column is `type(dims)`. Internal form: the
 * conformance kit checks a refusal by passing other dims.
 */
export async function checkVectorColumn(
  sql: Sql,
  t: VectorTable,
  dims: number,
  opts?: Opts,
): Promise<void> {
  const rows = await sql.unsafe<{ typname: string; typmod: number | string; formatted: string }>(
    `SELECT t.typname::text AS typname, a.atttypmod AS typmod, format_type(a.atttypid, a.atttypmod) AS formatted
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1::text AND c.relname = $2::text AND a.attname = $3::text
        AND a.attnum > 0 AND NOT a.attisdropped`,
    [t.table.schema, t.table.name, t.vector.column],
  );
  const expected = `${t.vector.type}(${dims})`;
  const found = rows[0];
  const emit = emitter(opts?.onEvent);
  if (found === undefined) {
    emit({
      name: "embed.column_mismatch",
      table: t.name,
      column: t.vector.column,
      database: null,
      expected,
    });
    throw refusals.columnMissing(t.name, t.table, t.vector.column, expected);
  }
  if (found.typname !== t.vector.type || Number(found.typmod) !== dims) {
    emit({
      name: "embed.column_mismatch",
      table: t.name,
      column: t.vector.column,
      database: found.formatted,
      expected,
    });
    throw refusals.columnType(t.name, t.table, t.vector.column, found.formatted, expected);
  }
}

/**
 * Refuses ERR_ROOTSTOCK_EMBED_COLUMN unless table `name`'s vector column is
 * the slice's `type(dims)` (pgvector keeps the dims as the column's typmod).
 * The table is found by schema and name in the catalog, not the search path;
 * a missing table or column refuses too. Emits `embed.column_mismatch` first.
 */
export async function assertVectorColumn(
  sql: Sql,
  slice: EmbedSlice,
  name: string,
  opts?: Opts,
): Promise<void> {
  const t = vectorTable("assertVectorColumn", slice, name);
  await checkVectorColumn(sql, t, t.vector.dims, opts);
}

/** Postgres's quote_literal for text without backslashes. */
function quoteLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/**
 * Refuses ERR_ROOTSTOCK_EMBED_FUNCTION unless table `name`'s hash function
 * agrees with the slice. `literalsInBody`: its body carries the model and the
 * dims as literals. `modelInKey`: its body does not match `modelPattern`, and
 * the table's primary key includes the model column. A missing function
 * refuses too. Emits `embed.function_mismatch` first.
 */
export async function assertHashFunction(
  sql: Sql,
  slice: EmbedSlice,
  name: string,
  opts?: Opts,
): Promise<void> {
  const call = "assertHashFunction";
  const t = vectorTable(call, slice, name);
  const fn = t.hashFunction;
  if (fn === null) {
    throw refusals.input(call, t.name, "name", "a table with a hashFunction", name);
  }
  const rows =
    fn.kind === "modelInKey"
      ? await sql.unsafe<{ def: string | null; model_in_key: boolean }>(
          `SELECT pg_get_functiondef(to_regprocedure($1::text)) AS def,
                  EXISTS (SELECT 1 FROM pg_catalog.pg_index i
                            JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
                           WHERE i.indrelid = to_regclass($2::text) AND i.indisprimary AND a.attname = $3::text) AS model_in_key`,
          [fn.signature, quoteTable(t.table), t.stamps.model],
        )
      : await sql.unsafe<{ def: string | null }>(
          "SELECT pg_get_functiondef(to_regprocedure($1::text)) AS def",
          [fn.signature],
        );
  const row = rows[0];
  const def = row?.def ?? null;
  const emit = emitter(opts?.onEvent);
  const mismatch = (f: FunctionFields) =>
    emit({ name: "embed.function_mismatch", table: t.name, ...f });
  if (def === null) {
    const f = { signature: fn.signature, hasModel: false, hasDims: false, databaseModel: null };
    mismatch(f);
    throw refusals.functionMissing(t.name, f);
  }
  const pattern = fn.modelPattern === null ? null : new RegExp(fn.modelPattern);
  const match = pattern?.exec(def) ?? null;
  const databaseModel = match?.[1] ?? null;
  const hasDims = def.includes(quoteLiteral(String(t.vector.dims)));
  if (fn.kind === "literalsInBody") {
    const f = {
      signature: fn.signature,
      hasModel: def.includes(quoteLiteral(slice.model)),
      hasDims,
      databaseModel,
    };
    if (f.hasModel && f.hasDims) return;
    mismatch(f);
    throw refusals.functionLiterals(t.name, f, slice.model, t.vector.dims);
  }
  const f = { signature: fn.signature, hasModel: match !== null, hasDims, databaseModel };
  const inKey = (row as { model_in_key?: unknown }).model_in_key === true;
  if (!f.hasModel && inKey) return;
  mismatch(f);
  throw refusals.functionModelInKey(t.name, f, t.table, t.stamps.model);
}
