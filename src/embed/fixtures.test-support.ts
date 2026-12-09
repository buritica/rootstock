import type { Sql } from "../db/index.ts";
import type { ConformanceFixture, RawRow } from "./conformance.ts";
import type { StaleReason } from "./predicate.ts";
import { type EmbedInput, type EmbedSlice, embedSlice, type Scalar } from "./slice.ts";

// Synthetic tables for the embed DB suites: one source table (`docs`) and
// four vector tables, one per shape the slice describes.
//   vectors: single row per key and model (modelMatch join), expression guard
//   rows:    single row per key (modelMatch reason), nullable stamp, int key
//   parts:   a set with a parts column, two autocommits, every model deleted
//   chunks:  a set without parts, atomic, an empty-set stamp, multi-row chunking

export const MODEL = "model-a";
export const CHUNKING = "cut-v2";
export const DIMS = 4;
export type TableName = "vectors" | "rows" | "parts" | "chunks";
export const TABLES: readonly TableName[] = ["vectors", "rows", "parts", "chunks"];

export function schemaSql(s: string): string {
  return `
CREATE SCHEMA "${s}";
CREATE TABLE "${s}".docs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  n serial UNIQUE,
  body text NOT NULL,
  attrs jsonb NOT NULL DEFAULT '{}'::jsonb,
  archived_at timestamptz
);
CREATE TABLE "${s}".doc_vectors (
  doc_id uuid NOT NULL,
  model text NOT NULL,
  hash text NOT NULL,
  embedding halfvec(${DIMS}) NOT NULL,
  dims int NOT NULL,
  refreshed_at timestamptz,
  PRIMARY KEY (doc_id, model)
);
CREATE TABLE "${s}".doc_rows (
  doc_n int PRIMARY KEY,
  model text NOT NULL,
  hash text,
  embedding vector(${DIMS})
);
CREATE TABLE "${s}".doc_parts (
  doc_id uuid NOT NULL,
  model text NOT NULL,
  hash text NOT NULL,
  chunking text,
  part int NOT NULL,
  parts int NOT NULL,
  embedding halfvec(${DIMS}) NOT NULL,
  char_start int NOT NULL,
  PRIMARY KEY (doc_id, model, part)
);
CREATE TABLE "${s}".doc_chunks (
  doc_id uuid NOT NULL,
  model text NOT NULL,
  hash text,
  chunking text,
  idx int NOT NULL,
  embedding halfvec(${DIMS}) NOT NULL,
  line int NOT NULL,
  PRIMARY KEY (doc_id, idx, model)
);
CREATE FUNCTION "${s}".doc_hash(body text) RETURNS text LANGUAGE sql IMMUTABLE
  AS 'SELECT md5(body || ''model-a'' || ''${DIMS}'')';
CREATE FUNCTION "${s}".plain_hash(body text) RETURNS text LANGUAGE sql IMMUTABLE
  AS 'SELECT md5(body)';
`;
}

export function sliceInput(s: string): EmbedInput {
  const source = (key: string, keyType: string) => ({
    from: `"${s}".docs d`,
    alias: "d",
    key: [key],
    keyTypes: [keyType],
    live: "d.archived_at IS NULL",
  });
  return {
    model: MODEL,
    chunking: CHUNKING,
    tables: {
      vectors: {
        table: { name: "doc_vectors" },
        key: ["doc_id"],
        modelMatch: "join",
        stamps: { model: "model", hash: "hash" },
        columns: { dims: "int" },
        conflict: ["doc_id", "model"],
        refreshOnWrite: ["refreshed_at"],
        vector: { column: "embedding", type: "halfvec", dims: DIMS },
        source: source("d.id", "uuid"),
        expectedHash: `"${s}".doc_hash(d.body)`,
        ceiling: { cap: 3, overrideFlag: "--allow-mass-reembed" },
      },
      rows: {
        table: { name: "doc_rows" },
        key: ["doc_n"],
        modelMatch: "reason",
        stamps: { model: "model", hash: "hash" },
        conflict: ["doc_n"],
        vector: { column: "embedding", type: "vector", dims: DIMS },
        source: source("d.n", "int"),
        ceiling: { cap: 3, overrideFlag: "--allow-mass-reembed" },
      },
      parts: {
        table: { name: "doc_parts" },
        key: ["doc_id"],
        modelMatch: "join",
        stamps: { model: "model", hash: "hash", chunking: "chunking" },
        set: {
          index: "part",
          parts: "parts",
          columns: { char_start: "int" },
          deleteAllModels: true,
          atomic: false,
        },
        chunkingScope: "stamped",
        vector: { column: "embedding", type: "halfvec", dims: DIMS },
        source: source("d.id", "uuid"),
        expectedHash: `"${s}".doc_hash(d.body)`,
        hashFunction: {
          kind: "literalsInBody",
          signature: `${s}.doc_hash(text)`,
          modelPattern: "'(model-[a-z])'",
        },
        ceiling: { cap: 3 },
      },
      chunks: {
        table: { name: "doc_chunks" },
        key: ["doc_id"],
        modelMatch: "join",
        stamps: { model: "model", hash: "hash", chunking: "chunking" },
        set: {
          index: "idx",
          columns: { line: "int" },
          deleteAllModels: false,
          atomic: true,
          emptyStamp: "d.attrs->>'emptyHash'",
        },
        chunkingScope: "multiRow",
        vector: { column: "embedding", type: "halfvec", dims: DIMS },
        source: source("d.id", "uuid"),
        expectedHash: `"${s}".plain_hash(d.body)`,
        hashFunction: {
          kind: "modelInKey",
          signature: `${s}.plain_hash(text)`,
          modelPattern: "model-",
        },
        ceiling: { cap: 3, overrideFlag: "--allow-mass-reembed" },
      },
    },
  };
}

export function sliceFor(s: string, over?: (input: EmbedInput) => EmbedInput): EmbedSlice {
  const input = sliceInput(s);
  return embedSlice(over === undefined ? input : over(input), { schema: s });
}

const REASONS: Record<TableName, readonly StaleReason[]> = {
  vectors: ["missing", "hashDrift"],
  rows: ["missing", "modelDrift", "unstamped"],
  parts: ["missing", "hashDrift", "chunkingDrift", "incomplete"],
  chunks: ["missing", "hashDrift", "chunkingDrift", "incomplete", "unstamped"],
};

const VEC = `[${new Array(DIMS).fill(0.25).join(",")}]`;

/** A fresh qualifying doc; its key for `table` and the hash a writer would stamp. */
export async function seedDoc(
  sql: Sql,
  s: string,
  table: TableName,
): Promise<{ key: Scalar[]; hash: string; id: string; n: number }> {
  const body = `doc ${crypto.randomUUID()}`;
  const [row] = await sql.unsafe<{ id: string; n: number; doc: string; plain: string }>(
    `INSERT INTO "${s}".docs (body) VALUES ($1::text)
     RETURNING id::text AS id, n, "${s}".doc_hash(body) AS doc, "${s}".plain_hash(body) AS plain`,
    [body],
  );
  if (row === undefined) throw new Error("seedDoc: no row");
  const n = Number(row.n);
  const key = table === "rows" ? [n] : [row.id];
  const hash = table === "chunks" ? row.plain : table === "rows" ? `sha-${n}` : row.doc;
  return { key, hash, id: row.id, n };
}

const keyColumn = (table: TableName) =>
  table === "rows" ? { col: "n", type: "int" } : { col: "id", type: "uuid" };

/** Inserts raw vector rows for `key`, filling the columns RawRow leaves out. */
export async function seedRows(
  sql: Sql,
  s: string,
  table: TableName,
  key: readonly Scalar[],
  rows: readonly RawRow[],
): Promise<void> {
  for (const r of rows) {
    const model = r.model ?? MODEL;
    const hash = r.hash === undefined ? "seeded" : r.hash;
    const k = key[0] as string | number;
    if (table === "vectors") {
      await sql.unsafe(
        `INSERT INTO "${s}".doc_vectors (doc_id, model, hash, embedding, dims) VALUES ($1::uuid, $2::text, $3::text, $4::halfvec, ${DIMS})`,
        [k, model, hash ?? "never-null", VEC],
      );
    } else if (table === "rows") {
      await sql.unsafe(
        `INSERT INTO "${s}".doc_rows (doc_n, model, hash, embedding) VALUES ($1::int, $2::text, $3::text, $4::vector)`,
        [k, model, hash, VEC],
      );
    } else if (table === "parts") {
      await sql.unsafe(
        `INSERT INTO "${s}".doc_parts (doc_id, model, hash, chunking, part, parts, embedding, char_start)
         VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::int, $6::int, $7::halfvec, $8::int)`,
        [
          k,
          model,
          hash ?? "never-null",
          r.chunking ?? null,
          r.index ?? 0,
          r.parts ?? 1,
          VEC,
          (r.index ?? 0) * 10,
        ],
      );
    } else {
      await sql.unsafe(
        `INSERT INTO "${s}".doc_chunks (doc_id, model, hash, chunking, idx, embedding, line)
         VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::int, $6::halfvec, $7::int)`,
        [k, model, hash, r.chunking ?? null, r.index ?? 0, VEC, r.index ?? 0],
      );
    }
  }
}

export function fixtureFor(s: string, table: TableName): ConformanceFixture {
  const { col, type } = keyColumn(table);
  return {
    seed: async (sql) => {
      const { key, hash } = await seedDoc(sql, s, table);
      return { key, hash };
    },
    mutate: async (sql, key) => {
      await sql.unsafe(
        `UPDATE "${s}".docs SET body = body || ' (edited)' WHERE ${col} = $1::${type}`,
        [key[0] as string | number],
      );
    },
    retire: async (sql, key) => {
      await sql.unsafe(`UPDATE "${s}".docs SET archived_at = now() WHERE ${col} = $1::${type}`, [
        key[0] as string | number,
      ]);
    },
    rowColumns: (i): Readonly<Record<string, Scalar>> =>
      table === "vectors"
        ? { dims: DIMS }
        : table === "parts"
          ? { char_start: i * 10 }
          : table === "chunks"
            ? { line: i }
            : {},
    seedRaw: (sql, key, rows) => seedRows(sql, s, table, key, rows),
    reasons: REASONS[table],
  };
}
