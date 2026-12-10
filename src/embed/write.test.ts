import { describe, expect, test } from "bun:test";
import type { Sql, Transactor, TxSql } from "../db/index.ts";
import { census } from "./census.ts";
import { embedErrorCode, type RootstockEmbedError } from "./errors.ts";
import { DIMS, sliceFor } from "./fixtures.test-support.ts";
import { assertHashFunction } from "./guards.ts";
import { guardedReplaceSet, guardedUpsertRow, type ReplaceSetInput } from "./write.ts";

// §5.4 and §13: every input refusal fires before any statement is sent
// (a counting Sql under a transactor that fails if it is ever used).

const slice = sliceFor("app");
let sent = 0;
const sql = Object.assign(
  async () => {
    sent += 1;
    throw new Error("no statement may be sent");
  },
  {
    unsafe: async () => {
      sent += 1;
      throw new Error("no statement may be sent");
    },
  },
) as unknown as Sql;
const t: Transactor = {
  id: "postgres-js",
  sql,
  begin: async () => {
    sent += 1;
    throw new Error("no transaction may start");
  },
};

async function refusal(p: Promise<unknown>): Promise<RootstockEmbedError> {
  sent = 0;
  try {
    await p;
  } catch (err) {
    expect(sent).toBe(0);
    if (embedErrorCode(err) !== undefined) return err as RootstockEmbedError;
    throw err;
  }
  throw new Error("expected a refusal");
}

const vec = () => new Array<number>(DIMS).fill(0.5);
const KEY = ["00000000-0000-0000-0000-000000000001"];

function chunks(over: Partial<ReplaceSetInput> = {}): ReplaceSetInput {
  return {
    key: KEY,
    guard: { kind: "expression", hash: "h" },
    rows: [{ vector: vec(), columns: { line: 0 } }],
    chunking: null,
    ...over,
  };
}

describe("guardedReplaceSet refuses before any statement", () => {
  test("vector width and elements (VECTOR)", async () => {
    const wide = await refusal(
      guardedReplaceSet(
        t,
        slice,
        "chunks",
        chunks({ rows: [{ vector: [1, 2], columns: { line: 0 } }] }),
      ),
    );
    expect(wide.code).toBe("ERR_ROOTSTOCK_EMBED_VECTOR");
    expect(wide.detail).toBe("chunks row 0: vector has 2 dimensions, expected 4");
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number]) {
      const rows = [
        { vector: vec(), columns: { line: 0 } },
        { vector: [0, 0, bad, 0], columns: { line: 1 } },
      ];
      const err = await refusal(guardedReplaceSet(t, slice, "chunks", chunks({ rows })));
      expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_VECTOR");
      expect(err.detail).toBe("chunks row 1: element 2 is not a finite number");
    }
    // A sparse array's hole is not a number.
    const holes = new Array<number>(DIMS);
    const sparse = await refusal(
      guardedReplaceSet(
        t,
        slice,
        "chunks",
        chunks({ rows: [{ vector: holes, columns: { line: 0 } }] }),
      ),
    );
    expect(sparse.detail).toBe("chunks row 0: element 0 is not a finite number");
  });

  test("key, columns, guard, chunking and after (INPUT)", async () => {
    const cases: [Partial<ReplaceSetInput>, string, string?][] = [
      [
        { key: [] },
        'guardedReplaceSet(chunks): key must be an array of 1 scalar value(s), one per key column (doc_id) — got "0 value(s)"',
      ],
      [
        { rows: [{ vector: vec(), columns: { line: 0, extra: 1 } }] },
        'guardedReplaceSet(chunks): rows[0].columns must be an object of scalars with exactly the columns line — got ["line","extra"]',
      ],
      [
        { rows: [{ vector: vec() }] },
        "guardedReplaceSet(chunks): rows[0].columns must be an object of scalars with exactly the columns line — got []",
      ],
      [
        { guard: { kind: "nope" } as never },
        'guardedReplaceSet(chunks): guard.kind must be "expression" or "priorStamp" or "exists" — got "nope"',
      ],
      [
        { guard: { kind: "priorStamp", hash: "h" } as never },
        "guardedReplaceSet(chunks): guard.prior must be a string or null — got undefined",
      ],
      [
        { chunking: "cut-v1" },
        'guardedReplaceSet(chunks): chunking must be the slice\'s chunking (cut-v2) or null — got "cut-v1"',
      ],
      [
        {
          guard: { kind: "priorStamp", hash: "h", prior: null },
          rows: [{ vector: vec(), columns: { char_start: 0 } }],
        },
        'guardedReplaceSet(parts): guard.kind must be a guard other than priorStamp on a table whose set is not atomic — got "priorStamp"',
        "parts",
      ],
      [
        { after: async () => {}, rows: [{ vector: vec(), columns: { char_start: 0 } }] },
        'guardedReplaceSet(parts): after must be absent on a table whose set is not atomic — got "function"',
        "parts",
      ],
    ];
    for (const [over, text, table = "chunks"] of cases) {
      const err = await refusal(guardedReplaceSet(t, slice, table, chunks(over)));
      expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_INPUT");
      expect(err.detail).toBe(text);
    }
    const notArray = await refusal(
      guardedReplaceSet(t, slice, "chunks", chunks({ rows: [{ vector: "v" as never }] })),
    );
    expect(notArray.detail).toBe(
      'guardedReplaceSet(chunks): rows[0].vector must be an array of numbers — got "string"',
    );
    // A set table with no chunking column takes no chunking stamp.
    const unchunked = sliceFor("app", (input) => {
      const parts = (input.tables as unknown as Record<string, Record<string, unknown>>)
        .parts as Record<string, unknown>;
      delete (parts.stamps as Record<string, unknown>).chunking;
      delete parts.chunkingScope;
      return input;
    });
    const stamped = await refusal(
      guardedReplaceSet(
        t,
        unchunked,
        "parts",
        chunks({
          guard: { kind: "expression", hash: "h" },
          rows: [{ vector: vec(), columns: { char_start: 0 } }],
          chunking: "cut-v2",
        }),
      ),
    );
    expect(stamped.detail).toBe(
      'guardedReplaceSet(parts): chunking must be absent on a table without a chunking column — got "cut-v2"',
    );
    const single = await refusal(guardedReplaceSet(t, slice, "vectors", chunks()));
    expect(single.detail).toBe(
      'guardedReplaceSet(vectors): name must be a set table — got "vectors"',
    );
  });
});

describe("guardedUpsertRow refuses before any statement", () => {
  test("vector, priorStamp, expression without an expected hash, columns, onMissing", async () => {
    const base = {
      key: [1],
      guard: { kind: "exists" as const, hash: "h" },
      vector: vec(),
      onMissing: "update" as const,
    };
    const wide = await refusal(guardedUpsertRow(t, slice, "rows", { ...base, vector: [1] }));
    expect(wide.detail).toBe("rows row 0: vector has 1 dimensions, expected 4");
    const texts: [object, string][] = [
      [
        { guard: { kind: "priorStamp", hash: "h", prior: null } },
        'guardedUpsertRow(rows): guard.kind must be "expression" or "exists" — got "priorStamp"',
      ],
      [
        { guard: { kind: "expression", hash: "h" } },
        'guardedUpsertRow(rows): guard.kind must be "exists" on a table without an expectedHash — got "expression"',
      ],
      [
        { columns: { x: 1 } },
        'guardedUpsertRow(rows): columns must be absent or {} (the table declares no columns) — got ["x"]',
      ],
      [
        { onMissing: "upsert" },
        'guardedUpsertRow(rows): onMissing must be "insert" or "update" — got "upsert"',
      ],
      [
        { key: [1.5] },
        'guardedUpsertRow(rows): key[0] must be a safe integer or a bigint for key type int — got "a non-integer or unsafe number"',
      ],
      [
        { columns: "secret" },
        'guardedUpsertRow(rows): columns must be absent or {} (the table declares no columns) — got "string"',
      ],
      [
        { key: [1n, 2] },
        'guardedUpsertRow(rows): key must be an array of 1 scalar value(s), one per key column (doc_n) — got "2 value(s)"',
      ],
    ];
    for (const [over, text] of texts) {
      const err = await refusal(guardedUpsertRow(t, slice, "rows", { ...base, ...over } as never));
      expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_INPUT");
      expect(err.detail).toBe(text);
    }
    const set = await refusal(guardedUpsertRow(t, slice, "parts", base));
    expect(set.detail).toBe(
      'guardedUpsertRow(parts): name must be a single-row table — got "parts"',
    );
  });
});

describe("a write error that is the guard's answer", () => {
  /** A transactor whose every statement fails with Postgres error `code`. */
  const failing = (code: string): Transactor => {
    const fail = async () => {
      throw Object.assign(new Error(`pg ${code}`), { code });
    };
    const q = Object.assign(fail, { unsafe: fail }) as unknown as Sql;
    return { ...t, sql: q, begin: async (fn) => fn(q as unknown as TxSql, undefined) };
  };
  const upsert = (tr: Transactor, events: string[]) =>
    guardedUpsertRow(
      tr,
      slice,
      "rows",
      { key: [1], guard: { kind: "exists", hash: "h" }, vector: vec(), onMissing: "insert" },
      { onEvent: (e) => events.push(`${e.name}:${"conflict" in e ? e.conflict : ""}`) },
    );

  test("23503 (the source row deleted mid-write) is a plain refusal, 23505 a conflict", async () => {
    const events: string[] = [];
    expect(await upsert(failing("23503"), events)).toEqual({
      landed: false,
      deleted: 0,
      written: 0,
    });
    expect(await upsert(failing("23505"), events)).toEqual({
      landed: false,
      deleted: 0,
      written: 0,
      conflict: true,
    });
    expect(events).toEqual(["embed.guard_refused:false", "embed.guard_refused:true"]);
    await expect(upsert(failing("57014"), [])).rejects.toThrow("pg 57014");
  });

  test("an atomic set write answers 23503 the same way", async () => {
    const r = await guardedReplaceSet(failing("23503"), slice, "chunks", chunks());
    expect(r).toEqual({ landed: false, deleted: 0, written: 0 });
  });
});

describe("census and the guards refuse their input before any statement", () => {
  test("census options", async () => {
    const texts: [object, string][] = [
      [
        { where: "d.x; drop" },
        'census(vectors): opts.where must be SQL text of 1 to 4000 characters without ;, --, /* or $, naming at least one alias-qualified column (alias.column) — got "d.x; drop"',
      ],
      [
        { where: "archived_at IS NULL" },
        'census(vectors): opts.where must be SQL text of 1 to 4000 characters without ;, --, /* or $, naming at least one alias-qualified column (alias.column) — got "archived_at IS NULL"',
      ],
      [
        { scope: "Surface A" },
        'census(vectors): opts.scope must be a name matching [a-z0-9][a-z0-9_.:-]{0,63} — got "Surface A"',
      ],
      [
        { extra: { n: -1 } },
        "census(vectors): opts.extra.n must be a non-negative safe integer — got -1",
      ],
      [
        { hash: "maybe" },
        'census(vectors): opts.hash must be "expression" or "none" — got "maybe"',
      ],
      [{ limit: 1 }, 'census(vectors): opts.limit must be absent — got "limit"'],
      [{ extra: 3 }, "census(vectors): opts.extra must be an object — got 3"],
      [
        { extra: { "bad key": 1 } },
        'census(vectors): opts.extra must be keyed by names matching [A-Za-z0-9_.:-]{1,64} — got "bad key"',
      ],
      [{ onEvent: "log" }, 'census(vectors): opts.onEvent must be a function — got "log"'],
    ];
    for (const [opts, text] of texts) {
      const err = await refusal(census(t, slice, "vectors", opts as never));
      expect(err.detail).toBe(text);
    }
  });

  test("census refuses a count past 2^53 - 1", async () => {
    const huge = (2n ** 53n).toString();
    // The count statement answers past 2^53 - 1; the per-model statement answers nothing.
    const tx = {
      unsafe: async (text: string) =>
        text.startsWith("SELECT") && !text.includes("GROUP BY") ? [{ qualifying: huge }] : [],
    } as unknown as TxSql;
    const counting: Transactor = {
      ...t,
      begin: (fn) => fn(tx, undefined),
    };
    let err: RootstockEmbedError | undefined;
    try {
      await census(counting, slice, "vectors");
    } catch (e) {
      err = e as RootstockEmbedError;
    }
    expect(err?.code).toBe("ERR_ROOTSTOCK_EMBED_INPUT");
    expect(err?.detail).toBe(
      `census(vectors): qualifying must be at most 2^53 - 1 — got "${huge}"`,
    );
  });

  test("a function guard on a table without one", async () => {
    const err = await refusal(assertHashFunction(sql, slice, "vectors"));
    expect(err.detail).toBe(
      'assertHashFunction(vectors): name must be a table with a hashFunction — got "vectors"',
    );
  });

  test("embedErrorCode reads the code from any copy", () => {
    expect(embedErrorCode({ code: "ERR_ROOTSTOCK_EMBED_PARTIAL" })).toBe(
      "ERR_ROOTSTOCK_EMBED_PARTIAL",
    );
    expect(embedErrorCode({ code: "ERR_ROOTSTOCK_RUNS_INPUT" })).toBeUndefined();
    expect(embedErrorCode(null)).toBeUndefined();
  });
});
