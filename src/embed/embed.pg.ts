import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Sql, Transactor } from "../db/index.ts";
import {
  openPooled,
  openTestTransactor,
  type TestTransactor,
} from "../db/transactor.pg-support.ts";
import { schemaFactory } from "../migrate/fixtures.pg-support.ts";
import { census } from "./census.ts";
import { embedConformanceCases } from "./conformance.ts";
import { embedErrorCode, type RootstockEmbedError } from "./errors.ts";
import type { EmbedEvent } from "./events.ts";
import {
  DIMS,
  fixtureFor,
  MODEL,
  schemaSql,
  seedDoc,
  seedRows,
  sliceFor,
  TABLES,
} from "./fixtures.test-support.ts";
import { assertHashFunction, assertVectorColumn } from "./guards.ts";
import { type EmbedSlice, embedSlice } from "./slice.ts";
import { guardedReplaceSet, guardedUpsertRow } from "./write.ts";

// W4 Stage E §13: the embed layer against a real server, once per transactor
// kind, each case in a schema of its own (synthetic tables in
// fixtures.test-support.ts).

let main: TestTransactor;
let pooled: TestTransactor;
let tx: Transactor;
let sql: Sql;
const { schema, dropAll } = schemaFactory("rs_emb");

beforeAll(async () => {
  main = openTestTransactor();
  pooled = openPooled(4);
  tx = main.transactor;
  sql = tx.sql;
  await sql.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
  await sql.unsafe("CREATE EXTENSION IF NOT EXISTS pgcrypto");
});

afterAll(async () => {
  await dropAll(sql);
  await pooled.close();
  await main.close();
});

interface Env {
  s: string;
  slice: EmbedSlice;
}

async function fresh(): Promise<Env> {
  const s = schema();
  for (const statement of schemaSql(s).split(";\n")) {
    if (statement.trim() !== "") await sql.unsafe(statement);
  }
  return { s, slice: sliceFor(s) };
}

const vec = (x = 0.5) => new Array<number>(DIMS).fill(x);

async function refusal(p: Promise<unknown>): Promise<RootstockEmbedError> {
  try {
    await p;
  } catch (err) {
    if (embedErrorCode(err) !== undefined) return err as RootstockEmbedError;
    throw err;
  }
  throw new Error("expected an embed refusal");
}

async function dump(s: string, table: string): Promise<string> {
  const rows = await sql.unsafe(`SELECT to_jsonb(x)::text AS j FROM "${s}".${table} x ORDER BY 1`);
  return JSON.stringify(rows);
}

describe("conformance kit on the synthetic tables", async () => {
  for (const table of TABLES) {
    test(`${table}: every case passes`, async () => {
      const { s, slice } = await fresh();
      for (const c of embedConformanceCases(slice, table, fixtureFor(s, table))) {
        try {
          await c.run(pooled.transactor);
        } catch (err) {
          throw new Error(`${table} / ${c.name}: ${(err as Error).message}`);
        }
      }
    });
  }
});

describe("census", () => {
  test("counts per reason, scope, stored rows by the delete's unit, one event", async () => {
    const { s, slice } = await fresh();
    const a = await seedDoc(sql, s, "parts");
    const b = await seedDoc(sql, s, "parts");
    // a: two stale parts under the current model and one under another; b: current.
    await seedRows(sql, s, "parts", a.key, [
      { index: 0, hash: "old", parts: 2, chunking: null },
      { index: 1, hash: "old", parts: 2, chunking: null },
      { index: 0, model: "model-z", hash: "old", parts: 1, chunking: null },
    ]);
    await seedRows(sql, s, "parts", b.key, [{ index: 0, hash: b.hash, parts: 1, chunking: null }]);
    const events: EmbedEvent[] = [];
    const where = `d.id IN ('${a.id}'::uuid, '${b.id}'::uuid)`;
    const c = await census(tx, slice, "parts", {
      where,
      scope: "surface-a",
      extra: { outside: 7 },
      onEvent: (e) => events.push(e),
    });
    expect(c).toEqual({
      table: "parts",
      scope: "surface-a",
      qualifying: 2,
      reasons: { missing: 0, hashDrift: 1, chunkingDrift: 0, incomplete: 0, unstamped: 0 },
      extra: { outside: 7 },
      candidates: 1,
      // deleteAllModels: every model's rows go.
      candidateStoredRows: 3,
      storedRows: 4,
      storedByModel: { [MODEL]: 3, "model-z": 1 },
    });
    expect(events).toEqual([{ name: "embed.census", ...c }]);

    // chunks deletes the current model's rows only.
    const d = await seedDoc(sql, s, "chunks");
    await seedRows(sql, s, "chunks", d.key, [
      { index: 0, hash: "old" },
      { index: 0, model: "model-z", hash: "old" },
    ]);
    const cc = await census(tx, slice, "chunks", { where: `d.id = '${d.id}'::uuid` });
    expect(cc.candidates).toBe(1);
    expect(cc.candidateStoredRows).toBe(1);
    // hash "none" drops hashDrift from the reasons.
    const none = await census(tx, slice, "chunks", {
      where: `d.id = '${d.id}'::uuid`,
      hash: "none",
    });
    expect(Object.keys(none.reasons)).not.toContain("hashDrift");
    expect(none.candidates).toBe(0);
  });

  test("an empty set with a recorded stamp is not missing, and drifts against it", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "chunks");
    const where = `d.id = '${d.id}'::uuid`;
    await sql.unsafe(
      `UPDATE "${s}".docs SET attrs = jsonb_build_object('emptyHash', $1::text) WHERE id = $2::uuid`,
      [d.hash, d.id],
    );
    expect((await census(tx, slice, "chunks", { where })).candidates).toBe(0);
    await sql.unsafe(`UPDATE "${s}".docs SET body = body || ' x' WHERE id = $1::uuid`, [d.id]);
    const c = await census(tx, slice, "chunks", { where });
    expect(c.reasons).toMatchObject({ missing: 0, hashDrift: 1 });
  });
});

describe("guardedReplaceSet", () => {
  test("atomic false: a refused insert keeps the committed delete", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "parts");
    await seedRows(sql, s, "parts", d.key, [{ index: 0, hash: d.hash, parts: 1 }]);
    // The source moves while the delete runs, so the insert's guard refuses.
    await sql.unsafe(
      `CREATE FUNCTION "${s}".move() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN UPDATE "${s}".docs SET body = body || '' moved''; RETURN OLD; END'`,
    );
    await sql.unsafe(
      `CREATE TRIGGER move BEFORE DELETE ON "${s}".doc_parts FOR EACH ROW EXECUTE FUNCTION "${s}".move()`,
    );
    const events: EmbedEvent[] = [];
    const r = await guardedReplaceSet(
      tx,
      slice,
      "parts",
      {
        key: d.key,
        guard: { kind: "expression", hash: d.hash },
        rows: [{ vector: vec(), columns: { char_start: 0 } }],
        chunking: null,
      },
      { onEvent: (e) => events.push(e) },
    );
    expect(r).toEqual({ landed: false, deleted: 1, written: 0 });
    expect(events).toEqual([
      { name: "embed.guard_refused", table: "parts", guard: "expression", conflict: false },
    ]);
    expect(await dump(s, "doc_parts")).toBe("[]");
  });

  test("atomic true: a refused insert leaves the table byte-identical", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "chunks");
    await seedRows(sql, s, "chunks", d.key, [{ index: 0, hash: d.hash }]);
    const before = await dump(s, "doc_chunks");
    await sql.unsafe(
      `CREATE FUNCTION "${s}".move() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN UPDATE "${s}".docs SET body = body || '' moved''; RETURN OLD; END'`,
    );
    await sql.unsafe(
      `CREATE TRIGGER move BEFORE DELETE ON "${s}".doc_chunks FOR EACH ROW EXECUTE FUNCTION "${s}".move()`,
    );
    const r = await guardedReplaceSet(tx, slice, "chunks", {
      key: d.key,
      guard: { kind: "expression", hash: d.hash },
      rows: [{ vector: vec(), columns: { line: 0 } }],
      chunking: null,
    });
    expect(r).toEqual({ landed: false, deleted: 0, written: 0 });
    expect(await dump(s, "doc_chunks")).toBe(before);
    // The trigger's own write rolled back with it.
    const [doc] = await sql.unsafe<{ body: string }>(
      `SELECT body FROM "${s}".docs WHERE id = $1::uuid`,
      [d.id],
    );
    expect(doc?.body.endsWith("moved")).toBe(false);
  });

  test("exists ignores a moved source; empty rows are the guarded delete alone", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "parts");
    await seedRows(sql, s, "parts", d.key, [
      { index: 0, hash: "x", parts: 1 },
      { index: 0, model: "model-z", hash: "x", parts: 1 },
    ]);
    await sql.unsafe(`UPDATE "${s}".docs SET body = 'other' WHERE id = $1::uuid`, [d.id]);
    const r = await guardedReplaceSet(tx, slice, "parts", {
      key: d.key,
      guard: { kind: "exists", hash: "h2" },
      rows: [
        { vector: vec(), columns: { char_start: 0 } },
        { vector: vec(), columns: { char_start: 10 } },
      ],
      chunking: "cut-v2",
    });
    expect(r).toEqual({ landed: true, deleted: 2, written: 2 });
    const rows = await sql.unsafe<{ part: number; parts: number; chunking: string; hash: string }>(
      `SELECT part, parts, chunking, hash FROM "${s}".doc_parts ORDER BY part`,
    );
    expect(rows.map((x) => ({ ...x, part: Number(x.part), parts: Number(x.parts) }))).toEqual([
      { part: 0, parts: 2, chunking: "cut-v2", hash: "h2" },
      { part: 1, parts: 2, chunking: "cut-v2", hash: "h2" },
    ]);
    const empty = await guardedReplaceSet(tx, slice, "parts", {
      key: d.key,
      guard: { kind: "exists", hash: "h3" },
      rows: [],
      chunking: null,
    });
    expect(empty).toEqual({ landed: true, deleted: 2, written: 0 });
    await sql.unsafe(`UPDATE "${s}".docs SET archived_at = now() WHERE id = $1::uuid`, [d.id]);
    const retired = await guardedReplaceSet(tx, slice, "parts", {
      key: d.key,
      guard: { kind: "exists", hash: "h3" },
      rows: [],
      chunking: null,
    });
    expect(retired).toEqual({ landed: false, deleted: 0, written: 0 });
  });

  test("atomic: after runs in the transaction; its throw rolls everything back", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "chunks");
    const input = {
      key: d.key,
      guard: { kind: "priorStamp" as const, hash: d.hash, prior: null },
      rows: [{ vector: vec(), columns: { line: 0 } }],
      chunking: null,
    };
    const boom = new Error("after failed");
    await expect(
      guardedReplaceSet(tx, slice, "chunks", {
        ...input,
        after: async () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(await dump(s, "doc_chunks")).toBe("[]");
    const r = await guardedReplaceSet(tx, slice, "chunks", {
      ...input,
      after: async (t) => {
        await t.unsafe(
          `UPDATE "${s}".docs SET attrs = jsonb_build_object('emptyHash', $1::text) WHERE id = $2::uuid`,
          [d.hash, d.id],
        );
      },
    });
    expect(r).toEqual({ landed: true, deleted: 0, written: 1 });
    // Empty rows clear the set; the stamp recorded by `after` is the anchor now.
    const cleared = await guardedReplaceSet(tx, slice, "chunks", {
      key: d.key,
      guard: { kind: "priorStamp", hash: d.hash, prior: d.hash },
      rows: [],
      chunking: null,
    });
    expect(cleared).toEqual({ landed: true, deleted: 1, written: 0 });
    const again = await guardedReplaceSet(tx, slice, "chunks", {
      key: d.key,
      guard: { kind: "priorStamp", hash: d.hash, prior: "something-else" },
      rows: [],
      chunking: null,
    });
    expect(again).toEqual({ landed: false, deleted: 0, written: 0 });
  });

  test("atomic exists: lands on a live source whatever its hash, refuses a retired one", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "chunks");
    await seedRows(sql, s, "chunks", d.key, [
      { index: 0, hash: "old" },
      { index: 1, hash: "old" },
    ]);
    await sql.unsafe(`UPDATE "${s}".docs SET body = 'moved' WHERE id = $1::uuid`, [d.id]);
    const write = () =>
      guardedReplaceSet(tx, slice, "chunks", {
        key: d.key,
        guard: { kind: "exists", hash: "h-new" },
        rows: [{ vector: vec(), columns: { line: 0 } }],
        chunking: null,
      });
    expect(await write()).toEqual({ landed: true, deleted: 2, written: 1 });
    await sql.unsafe(`UPDATE "${s}".docs SET archived_at = now() WHERE id = $1::uuid`, [d.id]);
    const before = await dump(s, "doc_chunks");
    expect(await write()).toEqual({ landed: false, deleted: 0, written: 0 });
    expect(await dump(s, "doc_chunks")).toBe(before);
  });

  test("non-atomic exists: a retired source refuses non-empty rows and deletes nothing", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "parts");
    await seedRows(sql, s, "parts", d.key, [{ index: 0, hash: "old", parts: 1 }]);
    await sql.unsafe(`UPDATE "${s}".docs SET archived_at = now() WHERE id = $1::uuid`, [d.id]);
    const before = await dump(s, "doc_parts");
    const r = await guardedReplaceSet(tx, slice, "parts", {
      key: d.key,
      guard: { kind: "exists", hash: "h-new" },
      rows: [{ vector: vec(), columns: { char_start: 0 } }],
      chunking: null,
    });
    expect(r).toEqual({ landed: false, deleted: 0, written: 0 });
    expect(await dump(s, "doc_parts")).toBe(before);
  });

  test("jsonb, timestamptz and boolean columns store exactly the text bound", async () => {
    const { s } = await fresh();
    await sql.unsafe(`CREATE TABLE "${s}".doc_typed (
      doc_id uuid NOT NULL,
      model text NOT NULL,
      hash text NOT NULL,
      idx int NOT NULL,
      embedding halfvec(${DIMS}) NOT NULL,
      meta jsonb NOT NULL,
      at timestamptz NOT NULL,
      flag boolean NOT NULL,
      PRIMARY KEY (doc_id, model, idx)
    )`);
    const slice = embedSlice(
      {
        model: MODEL,
        chunking: null,
        tables: {
          typed: {
            table: { name: "doc_typed" },
            key: ["doc_id"],
            modelMatch: "join",
            stamps: { model: "model", hash: "hash" },
            set: {
              index: "idx",
              columns: { meta: "jsonb", at: "timestamptz", flag: "boolean" },
              deleteAllModels: false,
              atomic: true,
            },
            vector: { column: "embedding", type: "halfvec", dims: DIMS },
            source: {
              from: `"${s}".docs d`,
              alias: "d",
              key: ["d.id"],
              keyTypes: ["uuid"],
              live: "d.archived_at IS NULL",
            },
            ceiling: { cap: 3 },
          },
        },
      },
      { schema: s },
    );
    const d = await seedDoc(sql, s, "parts");
    const at = "2026-01-02T03:04:05.123456+00:00";
    const r = await guardedReplaceSet(tx, slice, "typed", {
      key: d.key,
      guard: { kind: "exists", hash: "h" },
      rows: [
        { vector: vec(), columns: { meta: '{"a": 1, "b": [true, null]}', at, flag: true } },
        { vector: vec(), columns: { meta: "[]", at: "infinity", flag: false } },
      ],
    });
    expect(r).toEqual({ landed: true, deleted: 0, written: 2 });
    const rows = await sql.unsafe<{ kind: string; meta: string; exact: boolean; flag: string }>(
      `SELECT jsonb_typeof(meta) AS kind, meta::text AS meta, flag::text AS flag,
              at = CASE idx WHEN 0 THEN $1::text::timestamptz ELSE 'infinity'::timestamptz END AS exact
         FROM "${s}".doc_typed ORDER BY idx`,
      [at],
    );
    expect(rows.map((x) => ({ ...x }))).toEqual([
      { kind: "object", meta: '{"a": 1, "b": [true, null]}', exact: true, flag: "true" },
      { kind: "array", meta: "[]", exact: true, flag: "false" },
    ]);
  });

  test("a unique violation returns conflict, in both modes", async () => {
    const { s, slice } = await fresh();
    await sql.unsafe(`CREATE UNIQUE INDEX ON "${s}".doc_parts (char_start)`);
    await sql.unsafe(`CREATE UNIQUE INDEX ON "${s}".doc_chunks (line)`);
    const a = await seedDoc(sql, s, "parts");
    const b = await seedDoc(sql, s, "parts");
    await seedRows(sql, s, "parts", a.key, [{ index: 0, hash: a.hash, parts: 1 }]);
    await seedRows(sql, s, "parts", b.key, [{ index: 3, hash: b.hash, parts: 1 }]);
    const events: EmbedEvent[] = [];
    const parts = await guardedReplaceSet(
      tx,
      slice,
      "parts",
      {
        key: b.key,
        guard: { kind: "expression", hash: b.hash },
        rows: [{ vector: vec(), columns: { char_start: 0 } }],
        chunking: null,
      },
      { onEvent: (e) => events.push(e) },
    );
    expect(parts).toEqual({ landed: false, deleted: 1, written: 0, conflict: true });
    expect(events).toEqual([
      { name: "embed.guard_refused", table: "parts", guard: "expression", conflict: true },
    ]);

    const c = await seedDoc(sql, s, "chunks");
    const e = await seedDoc(sql, s, "chunks");
    await seedRows(sql, s, "chunks", c.key, [{ index: 0, hash: c.hash }]);
    await seedRows(sql, s, "chunks", e.key, [{ index: 5, hash: e.hash, model: "model-z" }]);
    const before = await dump(s, "doc_chunks");
    const chunks = await guardedReplaceSet(tx, slice, "chunks", {
      key: e.key,
      guard: { kind: "expression", hash: e.hash },
      rows: [{ vector: vec(), columns: { line: 0 } }],
      chunking: null,
    });
    expect(chunks).toEqual({ landed: false, deleted: 0, written: 0, conflict: true });
    expect(await dump(s, "doc_chunks")).toBe(before);
  });

  test("a partial insert throws PARTIAL (rolled back when atomic)", async () => {
    const { s, slice } = await fresh();
    for (const t of ["doc_chunks", "doc_parts"]) {
      const index = t === "doc_chunks" ? "idx" : "part";
      await sql.unsafe(
        `CREATE FUNCTION "${s}".drop_${t}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.${index} = 1 THEN RETURN NULL; END IF; RETURN NEW; END'`,
      );
      await sql.unsafe(
        `CREATE TRIGGER drop_one BEFORE INSERT ON "${s}".${t} FOR EACH ROW EXECUTE FUNCTION "${s}".drop_${t}()`,
      );
    }
    const c = await seedDoc(sql, s, "chunks");
    const err = await refusal(
      guardedReplaceSet(tx, slice, "chunks", {
        key: c.key,
        guard: { kind: "expression", hash: c.hash },
        rows: [0, 1, 2].map((i) => ({ vector: vec(), columns: { line: i } })),
        chunking: null,
      }),
    );
    expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_PARTIAL");
    expect(err.detail).toBe(
      "chunks: the guarded insert landed 2 of 3 rows; it is all-or-nothing by construction, so the driver or the statement is not what this code expects",
    );
    expect(await dump(s, "doc_chunks")).toBe("[]");
    const p = await seedDoc(sql, s, "parts");
    const partial = await refusal(
      guardedReplaceSet(tx, slice, "parts", {
        key: p.key,
        guard: { kind: "expression", hash: p.hash },
        rows: [0, 1].map((i) => ({ vector: vec(), columns: { char_start: i } })),
        chunking: null,
      }),
    );
    expect(partial.code).toBe("ERR_ROOTSTOCK_EMBED_PARTIAL");
  });
});

describe("guardedUpsertRow", () => {
  test("insert upserts on the conflict key and refreshes; a moved source is refused", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "vectors");
    const write = (hash: string, x: number) =>
      guardedUpsertRow(tx, slice, "vectors", {
        key: d.key,
        guard: { kind: "expression", hash },
        vector: vec(x),
        columns: { dims: DIMS },
        onMissing: "insert",
      });
    expect(await write(d.hash, 0.5)).toEqual({ landed: true, deleted: 0, written: 1 });
    expect(await write(d.hash, 0.25)).toEqual({ landed: true, deleted: 0, written: 1 });
    const rows = await sql.unsafe<{ embedding: string; refreshed: boolean }>(
      `SELECT embedding::text AS embedding, refreshed_at IS NOT NULL AS refreshed FROM "${s}".doc_vectors`,
    );
    expect(rows).toEqual([{ embedding: "[0.25,0.25,0.25,0.25]", refreshed: true }]);
    await sql.unsafe(`UPDATE "${s}".docs SET body = 'moved' WHERE id = $1::uuid`, [d.id]);
    const events: EmbedEvent[] = [];
    const refused = await guardedUpsertRow(
      tx,
      slice,
      "vectors",
      {
        key: d.key,
        guard: { kind: "expression", hash: d.hash },
        vector: vec(),
        columns: { dims: DIMS },
        onMissing: "insert",
      },
      { onEvent: (e) => events.push(e) },
    );
    expect(refused).toEqual({ landed: false, deleted: 0, written: 0 });
    expect(events).toEqual([
      { name: "embed.guard_refused", table: "vectors", guard: "expression", conflict: false },
    ]);
  });

  test("update: lands on an existing row, reports missing, and a refused guard", async () => {
    const { s, slice } = await fresh();
    const d = await seedDoc(sql, s, "rows");
    const write = () =>
      guardedUpsertRow(tx, slice, "rows", {
        key: d.key,
        guard: { kind: "exists", hash: d.hash },
        vector: vec(),
        onMissing: "update",
      });
    expect(await write()).toEqual({ landed: false, deleted: 0, written: 0, missing: true });
    await seedRows(sql, s, "rows", d.key, [{ model: "model-old", hash: null }]);
    expect(await write()).toEqual({ landed: true, deleted: 0, written: 1 });
    const [row] = await sql.unsafe<{ model: string; hash: string }>(
      `SELECT model, hash FROM "${s}".doc_rows WHERE doc_n = $1::int`,
      [d.n],
    );
    expect(row).toEqual({ model: MODEL, hash: d.hash });
    await sql.unsafe(`UPDATE "${s}".docs SET archived_at = now() WHERE id = $1::uuid`, [d.id]);
    expect(await write()).toEqual({ landed: false, deleted: 0, written: 0, missing: false });
  });

  test("a unique violation returns conflict", async () => {
    const { s, slice } = await fresh();
    await sql.unsafe(`CREATE UNIQUE INDEX ON "${s}".doc_vectors (dims)`);
    const a = await seedDoc(sql, s, "vectors");
    const b = await seedDoc(sql, s, "vectors");
    const write = (d: typeof a) =>
      guardedUpsertRow(tx, slice, "vectors", {
        key: d.key,
        guard: { kind: "expression", hash: d.hash },
        vector: vec(),
        columns: { dims: DIMS },
        onMissing: "insert",
      });
    expect((await write(a)).landed).toBe(true);
    expect(await write(b)).toEqual({ landed: false, deleted: 0, written: 0, conflict: true });
  });
});

describe("run-start guards", () => {
  test("column guard: pass, wrong dims, wrong type, missing column, missing table", async () => {
    const { s, slice } = await fresh();
    for (const t of ["vectors", "rows", "parts", "chunks"]) await assertVectorColumn(sql, slice, t);
    const variant = (
      over: (v: { column: string; type: "vector" | "halfvec"; dims: number }) => object,
      name?: string,
    ) =>
      sliceFor(s, (input) => {
        const vectors = input.tables.vectors as NonNullable<(typeof input.tables)[string]>;
        return {
          ...input,
          tables: {
            vectors: {
              ...vectors,
              ...(name === undefined ? {} : { table: { name } }),
              vector: { ...vectors.vector, ...over(vectors.vector) },
            },
          },
        };
      });
    const events: EmbedEvent[] = [];
    const dims = await refusal(
      assertVectorColumn(
        sql,
        variant(() => ({ dims: 5 })),
        "vectors",
        { onEvent: (e) => events.push(e) },
      ),
    );
    expect(dims.code).toBe("ERR_ROOTSTOCK_EMBED_COLUMN");
    expect(dims.detail).toBe(
      `${s}.doc_vectors.embedding is halfvec(4) in the database, but this code writes halfvec(5). Nothing was written. Migrate the column or fix the slice.`,
    );
    expect(events).toEqual([
      {
        name: "embed.column_mismatch",
        table: "vectors",
        column: "embedding",
        database: "halfvec(4)",
        expected: "halfvec(5)",
      },
    ]);
    const type = await refusal(
      assertVectorColumn(
        sql,
        variant(() => ({ type: "vector" })),
        "vectors",
      ),
    );
    expect(type.detail).toStartWith(
      `${s}.doc_vectors.embedding is halfvec(4) in the database, but this code writes vector(4).`,
    );
    const column = await refusal(
      assertVectorColumn(
        sql,
        variant(() => ({ column: "nope" })),
        "vectors",
      ),
    );
    expect(column.detail).toBe(`${s}.doc_vectors has no column nope. Nothing was written.`);
    const table = await refusal(
      assertVectorColumn(
        sql,
        variant(() => ({}), "nope"),
        "vectors",
      ),
    );
    expect(table.detail).toBe(`${s}.nope has no column embedding. Nothing was written.`);
  });

  test("function guard: both strategies and a missing function", async () => {
    const { s, slice } = await fresh();
    await assertHashFunction(sql, slice, "parts");
    await assertHashFunction(sql, slice, "chunks");
    const other = sliceFor(s, (input) => ({ ...input, model: "model-b" }));
    const events: EmbedEvent[] = [];
    const literals = await refusal(
      assertHashFunction(sql, other, "parts", { onEvent: (e) => events.push(e) }),
    );
    expect(literals.code).toBe("ERR_ROOTSTOCK_EMBED_FUNCTION");
    expect(literals.detail).toBe(
      `${s}.doc_hash(text) in the database does not hash with model "model-b" and dims 4 (has model: false, has dims: true). Every vector written now would read as stale once that is fixed. Nothing was written.`,
    );
    expect(literals).toMatchObject({
      signature: `${s}.doc_hash(text)`,
      hasModel: false,
      hasDims: true,
      databaseModel: "model-a",
    });
    expect(events).toEqual([
      {
        name: "embed.function_mismatch",
        table: "parts",
        signature: `${s}.doc_hash(text)`,
        hasModel: false,
        hasDims: true,
        databaseModel: "model-a",
      },
    ]);
    const withTable = (fn: object) =>
      sliceFor(s, (input) => ({
        ...input,
        tables: {
          chunks: {
            ...(input.tables.chunks as NonNullable<(typeof input.tables)[string]>),
            hashFunction: fn as never,
          },
        },
      }));
    const literal = await refusal(
      assertHashFunction(
        sql,
        withTable({ kind: "modelInKey", signature: `${s}.doc_hash(text)`, modelPattern: "model-" }),
        "chunks",
      ),
    );
    expect(literal.detail).toBe(
      `${s}.doc_hash(text) carries a model literal, or ${s}.doc_chunks's primary key lacks model: a model bump would rewrite rows instead of starting new ones. Nothing was written.`,
    );
    await sql.unsafe(`ALTER TABLE "${s}".doc_chunks DROP CONSTRAINT doc_chunks_pkey`);
    await sql.unsafe(`ALTER TABLE "${s}".doc_chunks ADD PRIMARY KEY (doc_id, idx)`);
    expect((await refusal(assertHashFunction(sql, slice, "chunks"))).code).toBe(
      "ERR_ROOTSTOCK_EMBED_FUNCTION",
    );
    const missing = await refusal(
      assertHashFunction(
        sql,
        withTable({ kind: "literalsInBody", signature: `${s}.nope(text)` }),
        "chunks",
      ),
    );
    expect(missing.detail).toBe(`${s}.nope(text) does not exist. Nothing was written.`);
    expect(missing).toMatchObject({ hasModel: false, hasDims: false, databaseModel: null });
  });
});
