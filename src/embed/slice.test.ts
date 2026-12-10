import { describe, expect, test } from "bun:test";
import { embedErrorCode, type RootstockEmbedError } from "./errors.ts";
import { sliceInput } from "./fixtures.test-support.ts";
import { assertEmbedSlice, type EmbedInput, embedSlice } from "./slice.ts";

// §13: every parser refusal in §2 with its text, and the defaults.

type Mutable = Record<string, unknown>;

/** The fixture input with `edit` applied to a deep copy; `t` is tables[table]. */
function edited(edit: (input: Mutable, t: Mutable) => void, table = "vectors"): EmbedInput {
  const input = structuredClone(sliceInput("app")) as unknown as Mutable;
  edit(input, (input.tables as Record<string, Mutable>)[table] as Mutable);
  return input as unknown as EmbedInput;
}

function refusal(input: EmbedInput): RootstockEmbedError {
  try {
    embedSlice(input, { schema: "app" });
  } catch (err) {
    expect(embedErrorCode(err)).toBe("ERR_ROOTSTOCK_EMBED_CONFIG");
    return err as RootstockEmbedError;
  }
  throw new Error("expected a refusal");
}

const detail = (edit: (input: Mutable, t: Mutable) => void, table?: string) =>
  refusal(edited(edit, table)).detail;

describe("embedSlice", () => {
  test("parses the four shapes, frozen, with defaults filled", () => {
    const slice = embedSlice(sliceInput("app"), { schema: "app" });
    assertEmbedSlice("test", slice);
    expect(Object.isFrozen(slice)).toBe(true);
    expect(Object.keys(slice.tables)).toEqual(["vectors", "rows", "parts", "chunks"]);
    const rows = slice.tables.rows;
    expect(rows).toMatchObject({
      name: "rows",
      table: { schema: "app", name: "doc_rows" },
      stamps: { model: "model", hash: "hash", chunking: null },
      set: null,
      chunkingScope: null,
      columns: {},
      conflict: ["doc_n"],
      refreshOnWrite: [],
      expectedHash: null,
      hashFunction: null,
      ceiling: { cap: 3, overrideFlag: "--allow-mass-reembed" },
    });
    expect(slice.tables.parts?.set).toEqual({
      index: "part",
      parts: "parts",
      columns: { char_start: "int" },
      deleteAllModels: true,
      atomic: false,
      emptyStamp: null,
    });
    expect(slice.tables.parts?.conflict).toBeNull();
    expect(slice.tables.parts?.ceiling.overrideFlag).toBeNull();
    expect(slice.tables.parts?.hashFunction).toEqual({
      kind: "literalsInBody",
      signature: "app.doc_hash(text)",
      modelPattern: "'(model-[a-z])'",
    });
    // No defaults: the schema is "public".
    expect(embedSlice(sliceInput("app")).tables.rows?.table.schema).toBe("public");
  });

  test("the error carries the code, the table and the prefixed text", () => {
    const err = refusal(edited((_, t) => (t.key = ["Bad"])));
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("RootstockEmbedError");
    expect(err.table).toBe("vectors");
    expect(err.message).toBe(`rootstock embed: ${err.detail}`);
    expect(err.detail).toBe(
      'embed.tables.vectors.key[0]: must be an identifier matching [a-z_][a-z0-9_]* of at most 63 bytes — got "Bad"',
    );
  });

  test("top-level fields", () => {
    expect(detail((i) => (i.extra = 1))).toBe('embed.extra: is not a known key — got "extra"');
    expect(detail((i) => delete i.model)).toBe("embed.model: is required — got undefined");
    expect(detail((i) => (i.model = "a b"))).toBe(
      'embed.model: must be a model matching [A-Za-z0-9_./:-]{1,128} — got "a b"',
    );
    expect(detail((i) => (i.chunking = "it's"))).toBe(
      `embed.chunking: must be null or a version matching [A-Za-z0-9_.:-]{1,128} — got "it's"`,
    );
    expect(detail((i) => (i.tables = {}))).toBe(
      "embed.tables: must be an object of 1 to 16 tables — got 0",
    );
    expect(
      detail((i) => {
        const tables = i.tables as Mutable;
        for (let n = 0; n < 13; n += 1) tables[`t${n}`] = tables.rows;
      }),
    ).toBe("embed.tables: must be an object of 1 to 16 tables — got 17");
    expect(detail((i) => ((i.tables as Mutable).Bad = {}))).toBe(
      'embed.tables.Bad: must be keyed by a name matching [a-z0-9][a-z0-9_.:-]{0,63} — got "Bad"',
    );
  });

  test("a table's keys and identifiers", () => {
    expect(detail((_, t) => (t.alias = "x"))).toBe(
      'embed.tables.vectors.alias: is not a known key — got "alias"',
    );
    expect(detail((_, t) => delete t.ceiling)).toBe(
      "embed.tables.vectors.ceiling: is required — got undefined",
    );
    expect(detail((_, t) => (t.table = { schema: "app" }))).toBe(
      "embed.tables.vectors.table.name: is required — got undefined",
    );
    expect(detail((_, t) => (t.table = { name: "x", schema: "A" }))).toBe(
      'embed.tables.vectors.table.schema: must be an identifier matching [a-z_][a-z0-9_]* of at most 63 bytes — got "A"',
    );
    expect(detail((_, t) => (t.key = ["a", "b", "c", "d", "e"]))).toBe(
      'embed.tables.vectors.key: must be an array of 1 to 4 unique column names — got ["a","b","c","d","e"]',
    );
    expect(detail((_, t) => (t.key = ["a", "a"]))).toBe(
      'embed.tables.vectors.key[1]: must be a column not listed earlier — got "a"',
    );
    expect(detail((_, t) => (t.modelMatch = "both"))).toBe(
      'embed.tables.vectors.modelMatch: must be "join" or "reason" — got "both"',
    );
    expect(detail((_, t) => ((t.stamps as Mutable).hash = "Hash"))).toBe(
      'embed.tables.vectors.stamps.hash: must be an identifier matching [a-z_][a-z0-9_]* of at most 63 bytes — got "Hash"',
    );
    expect(detail((_, t) => ((t.vector as Mutable).dims = 16_001))).toBe(
      "embed.tables.vectors.vector.dims: must be an integer from 1 to 16000 — got 16001",
    );
    expect(detail((_, t) => ((t.vector as Mutable).type = "bit"))).toBe(
      'embed.tables.vectors.vector.type: must be "vector" or "halfvec" — got "bit"',
    );
    expect(detail((_, t) => (t.columns = { dims: "int4" }))).toBe(
      'embed.tables.vectors.columns.dims: must be a column type: int, integer, bigint, smallint, text, uuid, boolean, real, double precision, numeric, jsonb, date, timestamptz or timestamp, optionally followed by [] — got "int4"',
    );
    expect(detail((_, t) => ((t.source as Mutable).keyTypes = ["text[]", "int"]))).toBe(
      'embed.tables.vectors.source.keyTypes: must be 1 type(s), one per key column — got ["text[]","int"]',
    );
  });

  test("objects and arrays where the slice needs them", () => {
    expect(detail((_, t) => (t.stamps = "model"))).toBe(
      'embed.tables.vectors.stamps: must be an object — got "model"',
    );
    expect(detail((_, t) => ((t.source as Mutable).key = "d.id"))).toBe(
      'embed.tables.vectors.source.key: must be an array of 1 to 4 SQL expressions — got "d.id"',
    );
    expect(detail((_, t) => ((t.source as Mutable).keyTypes = []))).toBe(
      "embed.tables.vectors.source.keyTypes: must be an array of 1 to 4 column types — got []",
    );
  });

  test("reserved aliases", () => {
    for (const alias of ["w", "v"]) {
      expect(detail((_, t) => ((t.source as Mutable).alias = alias))).toBe(
        `embed.tables.vectors.source.alias: must be an alias other than the reserved w and v — got "${alias}"`,
      );
    }
  });

  test("raw SQL text", () => {
    const rule =
      "SQL text of 1 to 4000 characters without ;, --, /* or $, naming at least one alias-qualified column (alias.column)";
    for (const bad of [
      "d.x; drop",
      "d.x -- c",
      "d.x /* c */",
      "d.x = $1",
      "   ",
      "archived_at IS NULL",
      `d.${"x".repeat(4_000)}`,
    ]) {
      expect(detail((_, t) => ((t.source as Mutable).live = bad))).toBe(
        `embed.tables.vectors.source.live: must be ${rule} — got ${JSON.stringify(bad)}`,
      );
    }
    expect(detail((_, t) => (t.expectedHash = "md5(body)"))).toStartWith(
      "embed.tables.vectors.expectedHash: must be SQL text",
    );
    expect(detail((_, t) => ((t.source as Mutable).key = ["id"]))).toStartWith(
      "embed.tables.vectors.source.key[0]: must be SQL text",
    );
    expect(detail((_, t) => ((t.set as Mutable).emptyStamp = "x"), "chunks")).toStartWith(
      "embed.tables.chunks.set.emptyStamp: must be SQL text",
    );
    // A FROM clause need not name a qualified column; the other rules hold.
    expect(() =>
      embedSlice(edited((_, t) => ((t.source as Mutable).from = "docs d"))),
    ).not.toThrow();
    expect(detail((_, t) => ((t.source as Mutable).from = "docs d;"))).toBe(
      'embed.tables.vectors.source.from: must be SQL text of 1 to 4000 characters without ;, --, /* or $ — got "docs d;"',
    );
  });

  test("hash function", () => {
    expect(detail((_, t) => ((t.hashFunction as Mutable).signature = "app.f('x')"), "parts")).toBe(
      `embed.tables.parts.hashFunction.signature: must be a function signature like schema.name(text,text) in lowercase — got "app.f('x')"`,
    );
    expect(detail((_, t) => ((t.hashFunction as Mutable).modelPattern = "("), "parts")).toBe(
      'embed.tables.parts.hashFunction.modelPattern: must be a regular expression that compiles — got "("',
    );
    expect(detail((_, t) => ((t.hashFunction as Mutable).modelPattern = "model"), "parts")).toBe(
      'embed.tables.parts.hashFunction.modelPattern: must be a regular expression with exactly one capture group — got "model"',
    );
    expect(detail((_, t) => delete (t.hashFunction as Mutable).modelPattern, "chunks")).toBe(
      "embed.tables.chunks.hashFunction.modelPattern: is required — got undefined",
    );
    expect(detail((_, t) => delete t.expectedHash, "parts")).toBe(
      "embed.tables.parts.expectedHash: is required — got undefined",
    );
  });

  test("shape rules", () => {
    expect(detail((_, t) => ((t.source as Mutable).key = ["d.id", "d.n"]))).toBe(
      'embed.tables.vectors.source.key: must be 1 expression(s), one per key column — got ["d.id","d.n"]',
    );
    expect(detail((_, t) => delete (t.stamps as Mutable).chunking, "parts")).toBe(
      'embed.tables.parts.chunkingScope: must be absent unless stamps.chunking is declared — got "stamped"',
    );
    expect(detail((i) => (i.chunking = null), "parts")).toBe(
      'embed.tables.parts.chunkingScope: must be absent while the slice\'s chunking is null — got "stamped"',
    );
    expect(
      detail((_, t) => {
        t.chunkingScope = "stamped";
        (t.stamps as Mutable).chunking = "chunking";
      }),
    ).toBe(
      'embed.tables.vectors.chunkingScope: must be absent unless set is declared — got "stamped"',
    );
    expect(detail((_, t) => ((t.stamps as Mutable).chunking = "chunking"))).toBe(
      'embed.tables.vectors.stamps.chunking: must be absent on a single-row table (no set) — got "chunking"',
    );
    expect(detail((_, t) => (t.modelMatch = "reason"), "parts")).toBe(
      'embed.tables.parts.modelMatch: must be "join" on a set table — got "reason"',
    );
    expect(detail((_, t) => (t.columns = { x: "int" }), "parts")).toBe(
      'embed.tables.parts.columns: must be absent on a set table (use set.columns) — got {"x":"int"}',
    );
    expect(detail((_, t) => (t.conflict = ["doc_id"]), "parts")).toBe(
      'embed.tables.parts.conflict: must be absent on a set table — got ["doc_id"]',
    );
    expect(detail((_, t) => delete t.conflict)).toBe(
      "embed.tables.vectors.conflict: is required — got undefined",
    );
    expect(detail((_, t) => (t.conflict = ["doc_id"]))).toBe(
      'embed.tables.vectors.conflict: must be a list including the model stamp column model when modelMatch is "join" — got ["doc_id"]',
    );
    expect(detail((_, t) => (t.columns = { hash: "text" }))).toBe(
      'embed.tables.vectors.columns.hash: must be a column name used once across the table — got "hash"',
    );
    expect(detail((_, t) => (t.refreshOnWrite = ["embedding"]))).toBe(
      'embed.tables.vectors.refreshOnWrite[0]: must be a column name used once across the table — got "embedding"',
    );
  });

  test("ceiling", () => {
    expect(detail((_, t) => ((t.ceiling as Mutable).cap = 0))).toBe(
      "embed.tables.vectors.ceiling.cap: must be an integer from 1 to 10000000 — got 0",
    );
    expect(detail((_, t) => ((t.ceiling as Mutable).overrideFlag = "-x"))).toBe(
      'embed.tables.vectors.ceiling.overrideFlag: must be a flag matching --[a-z0-9-]{1,63} — got "-x"',
    );
  });

  test("the brand refuses a hand-built slice", () => {
    expect(() => assertEmbedSlice("census", { model: "m", chunking: null, tables: {} })).toThrow(
      "census: expected a EmbedSlice built by embedSlice() — got an object that parser did not return",
    );
  });
});
