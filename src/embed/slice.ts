// The embed config slice (contract §2): one entry per vector table, naming
// its key, stamps, vector column, source and ceiling. Every identifier is
// spliced through quoteIdentifier/quoteTable; every raw SQL text is the
// consumer's own code, checked here for the mistakes a loose check can see.

import {
  type Brand,
  bounded,
  identifier,
  isRecord,
  own,
  type SliceRefusals,
  sliceBrand,
  tableRef,
} from "../internal/slice.ts";
import { refusals } from "./errors.ts";

/** What every transactor binds (drizzle refuses non-scalars). */
export type Scalar = string | number | boolean | bigint | null;

/**
 * A column's Postgres type, for casting a bound value:
 * `int|integer|bigint|smallint|text|uuid|boolean|real|double precision|numeric|jsonb|date|timestamptz|timestamp`,
 * optionally followed by `[]`.
 */
export type ColumnType = string;

export interface EmbedInput {
  /** The model every write stamps; matches [A-Za-z0-9_./:-]{1,128}. */
  model: string;
  /** The chunking version a set stamps, matching [A-Za-z0-9_.:-]{1,128}; null when no table has a chunking column. */
  chunking: string | null;
  /** 1 to 16 vector tables, each keyed by a name matching [a-z0-9][a-z0-9_.:-]{0,63}. */
  tables: Record<string, VectorTableInput>;
}

export interface VectorTableInput {
  /** The schema defaults to the parser's `defaults.schema`, else "public". */
  table: { schema?: string; name: string };
  /** Vector-table columns holding the source key, 1 to 4. */
  key: readonly string[];
  /** join: the anchor join filters on model; reason: another model's row is modelDrift. */
  modelMatch: "join" | "reason";
  stamps: { model: string; hash: string; chunking?: string };
  set?: {
    /** 0-based contiguous position; the anchor row is index 0. */
    index: string;
    /** The declared set size column, when the table has one. */
    parts?: string;
    columns?: Record<string, ColumnType>;
    /** The guarded delete removes the key's rows under every model. */
    deleteAllModels: boolean;
    /** Delete and insert in one transaction (true) or two autocommits (false). */
    atomic: boolean;
    /** SQL over the source alias: the stamp recorded when the set is empty. */
    emptyStamp?: string;
  };
  chunkingScope?: "stamped" | "multiRow";
  /** dims 1 to 16000. */
  vector: { column: string; type: "vector" | "halfvec"; dims: number };
  /** Single-row tables: per-row columns the writer supplies. */
  columns?: Record<string, ColumnType>;
  /** Single-row tables: the primary key for ON CONFLICT. */
  conflict?: readonly string[];
  /** Columns set to now() on every write. */
  refreshOnWrite?: readonly string[];
  source: {
    /**
     * FROM-clause text, code-owned; join with explicit JOIN … ON, never commas
     * (statements append a LEFT JOIN). It must yield at most one row per key:
     * put a one-to-many condition in `live` as EXISTS, never a JOIN here.
     */
    from: string;
    /** The source row's alias inside `from`; neither `w` nor `v`. */
    alias: string;
    /** Source expressions matching `key`, e.g. ["e.id"]. */
    key: readonly string[];
    /** Casts for binding key values. */
    keyTypes: readonly ColumnType[];
    /** WHERE text: the source row qualifies. */
    live: string;
  };
  /** SQL over the source alias; a NULL result means unknown (never drift). */
  expectedHash?: string;
  hashFunction?:
    | { kind: "literalsInBody"; signature: string; modelPattern?: string }
    | { kind: "modelInKey"; signature: string; modelPattern: string };
  /** cap 1 to 10 000 000; overrideFlag matches --[a-z0-9-]{1,63}; absent = no override. */
  ceiling: { cap: number; overrideFlag?: string };
}

export interface VectorSet {
  readonly index: string;
  readonly parts: string | null;
  /** {} when omitted. */
  readonly columns: Readonly<Record<string, ColumnType>>;
  readonly deleteAllModels: boolean;
  readonly atomic: boolean;
  readonly emptyStamp: string | null;
}

/** One vector table, as `embedSlice` resolves it. */
export interface VectorTable {
  /** The key it was declared under in `tables`. */
  readonly name: string;
  readonly table: { readonly schema: string; readonly name: string };
  readonly key: readonly string[];
  readonly modelMatch: "join" | "reason";
  readonly stamps: {
    readonly model: string;
    readonly hash: string;
    readonly chunking: string | null;
  };
  readonly set: VectorSet | null;
  readonly chunkingScope: "stamped" | "multiRow" | null;
  readonly vector: {
    readonly column: string;
    readonly type: "vector" | "halfvec";
    readonly dims: number;
  };
  /** {} when omitted. */
  readonly columns: Readonly<Record<string, ColumnType>>;
  /** null on set tables. */
  readonly conflict: readonly string[] | null;
  /** [] when omitted. */
  readonly refreshOnWrite: readonly string[];
  readonly source: {
    readonly from: string;
    readonly alias: string;
    readonly key: readonly string[];
    readonly keyTypes: readonly ColumnType[];
    readonly live: string;
  };
  readonly expectedHash: string | null;
  readonly hashFunction:
    | {
        readonly kind: "literalsInBody";
        readonly signature: string;
        readonly modelPattern: string | null;
      }
    | { readonly kind: "modelInKey"; readonly signature: string; readonly modelPattern: string }
    | null;
  readonly ceiling: { readonly cap: number; readonly overrideFlag: string | null };
}

declare const embedSliceBrand: unique symbol;
export interface EmbedSlice {
  readonly [embedSliceBrand]: true;
  readonly model: string;
  readonly chunking: string | null;
  /** In declaration order. */
  readonly tables: Readonly<Record<string, VectorTable>>;
}

const KEYS: ReadonlySet<string> = new Set(["model", "chunking", "tables"]);
const TABLE_KEYS: ReadonlySet<string> = new Set([
  "table",
  "key",
  "modelMatch",
  "stamps",
  "set",
  "chunkingScope",
  "vector",
  "columns",
  "conflict",
  "refreshOnWrite",
  "source",
  "expectedHash",
  "hashFunction",
  "ceiling",
]);
const TABLE_REQUIRED = ["table", "key", "modelMatch", "stamps", "vector", "source", "ceiling"];
const STAMP_KEYS: ReadonlySet<string> = new Set(["model", "hash", "chunking"]);
const SET_KEYS: ReadonlySet<string> = new Set([
  "index",
  "parts",
  "columns",
  "deleteAllModels",
  "atomic",
  "emptyStamp",
]);
const VECTOR_KEYS: ReadonlySet<string> = new Set(["column", "type", "dims"]);
const SOURCE_KEYS: ReadonlySet<string> = new Set(["from", "alias", "key", "keyTypes", "live"]);
const HASH_FUNCTION_KEYS: ReadonlySet<string> = new Set(["kind", "signature", "modelPattern"]);
const CEILING_KEYS: ReadonlySet<string> = new Set(["cap", "overrideFlag"]);

/** A table name or census scope (the runs slice's name rule). */
export const NAME = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
/** A model (the runs slice's model-key rule). */
const MODEL = /^[A-Za-z0-9_./:-]{1,128}$/;
const CHUNKING = /^[A-Za-z0-9_.:-]{1,128}$/;
const COLUMN_TYPE =
  /^(int|integer|bigint|smallint|text|uuid|boolean|real|double precision|numeric|jsonb|date|timestamptz|timestamp)(\[\])?$/;
const SIGNATURE = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*\((?:[a-z ]+(?:,[a-z ]+)*)?\)$/;
const FLAG = /^--[a-z0-9-]{1,63}$/;
const QUALIFIED = /\b[a-z_][a-z0-9_]*\./;
const FORBIDDEN_IN_SQL = [";", "--", "/*", "$"];
const MAX_SQL_CHARS = 4_000;
/** The aliases the statements use for the vector table; a source alias may be neither. */
const RESERVED_ALIASES: readonly string[] = ["w", "v"];

const E_SQL = `SQL text of 1 to ${MAX_SQL_CHARS} characters without ;, --, /* or $`;
/** The raw-text rule, as a refusal states it. */
export const E_RAW_SQL = `${E_SQL}, naming at least one alias-qualified column (alias.column)`;
const E_COLUMN_TYPE =
  "a column type: int, integer, bigint, smallint, text, uuid, boolean, real, double precision, numeric, jsonb, date, timestamptz or timestamp, optionally followed by []";

/**
 * True when `value` is raw SQL text the slice accepts: non-blank, at most
 * 4000 characters, without `;`, `--`, `/*` or `$`, and, when `qualified`,
 * naming at least one alias-qualified reference. A loose check: it catches
 * typos, not attacks; the text is the consumer's own code.
 */
export function isRawSql(value: unknown, qualified: boolean): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= MAX_SQL_CHARS &&
    !FORBIDDEN_IN_SQL.some((s) => value.includes(s)) &&
    (!qualified || QUALIFIED.test(value))
  );
}

/** True when `value` is a column type the slice accepts. */
function isColumnType(value: unknown): value is ColumnType {
  return typeof value === "string" && COLUMN_TYPE.test(value);
}

/** The slice's refusals as ERR_ROOTSTOCK_EMBED_CONFIG, in the shared helpers' shape. */
function refusalsFor(table?: string): SliceRefusals {
  const invalid = (path: string, expected: string, value: unknown): Error =>
    refusals.config(path, `must be ${expected}`, value, table);
  return {
    required: (path) => refusals.config(path, "is required", undefined, table),
    invalid,
    refuseUnknownKeys(record, known, at) {
      for (const key of Object.keys(record)) {
        // Names the key, never its value.
        if (!known.has(key)) throw refusals.config(`${at}${key}`, "is not a known key", key, table);
      }
    },
    record(path, value) {
      if (isRecord(value)) return value;
      throw invalid(path, "an object", value);
    },
  };
}

const brand: Brand<EmbedSlice> = sliceBrand("EmbedSlice", "embedSlice");

type Fields = Record<string, unknown>;

/** One table's parser state: its refusals and the path prefix of its fields. */
class TableParser {
  readonly refuse: SliceRefusals;
  readonly at: string;
  constructor(name: string) {
    this.refuse = refusalsFor(name);
    this.at = `tables.${name}.`;
  }

  fields(
    path: string,
    raw: unknown,
    known: ReadonlySet<string>,
    required: readonly string[],
  ): Fields {
    const out = this.refuse.record(`${this.at}${path}`, raw);
    this.refuse.refuseUnknownKeys(out, known, `${this.at}${path}.`);
    for (const key of required) {
      if (own(out, key) === undefined) throw this.refuse.required(`${this.at}${path}.${key}`);
    }
    return out;
  }

  invalid(path: string, expected: string, value: unknown): Error {
    return this.refuse.invalid(`${this.at}${path}`, expected, value);
  }

  ident(path: string, value: unknown): string {
    return identifier(this.refuse, `${this.at}${path}`, value);
  }

  idents(path: string, raw: unknown, min: number, max: number): readonly string[] {
    if (!Array.isArray(raw) || raw.length < min || raw.length > max) {
      throw this.invalid(path, `an array of ${min} to ${max} unique column names`, raw);
    }
    const out: string[] = [];
    raw.forEach((v: unknown, i) => {
      const name = this.ident(`${path}[${i}]`, v);
      if (out.includes(name)) throw this.invalid(`${path}[${i}]`, "a column not listed earlier", v);
      out.push(name);
    });
    return Object.freeze(out);
  }

  bool(path: string, value: unknown): boolean {
    if (typeof value !== "boolean") throw this.invalid(path, "true or false", value);
    return value;
  }

  oneOf<T extends string>(path: string, value: unknown, options: readonly T[]): T {
    if (typeof value !== "string" || !options.includes(value as T)) {
      throw this.invalid(path, options.map((o) => `"${o}"`).join(" or "), value);
    }
    return value as T;
  }

  sql(path: string, value: unknown, qualified = true): string {
    if (!isRawSql(value, qualified)) throw this.invalid(path, qualified ? E_RAW_SQL : E_SQL, value);
    return value;
  }

  columnType(path: string, value: unknown): ColumnType {
    if (!isColumnType(value)) throw this.invalid(path, E_COLUMN_TYPE, value);
    return value;
  }

  columnMap(path: string, raw: unknown): Readonly<Record<string, ColumnType>> {
    if (raw === undefined) return Object.freeze({});
    const map = this.refuse.record(`${this.at}${path}`, raw);
    const out: [string, ColumnType][] = [];
    for (const col of Object.keys(map)) {
      this.ident(`${path}.${col}`, col);
      out.push([col, this.columnType(`${path}.${col}`, map[col])]);
    }
    return Object.freeze(Object.fromEntries(out));
  }
}

function parseStamps(p: TableParser, f: Fields): VectorTable["stamps"] {
  const s = p.fields("stamps", own(f, "stamps"), STAMP_KEYS, ["model", "hash"]);
  const rawChunking = own(s, "chunking");
  return Object.freeze({
    model: p.ident("stamps.model", own(s, "model")),
    hash: p.ident("stamps.hash", own(s, "hash")),
    chunking: rawChunking === undefined ? null : p.ident("stamps.chunking", rawChunking),
  });
}

function parseSet(p: TableParser, rawSet: unknown): VectorSet | null {
  if (rawSet === undefined) return null;
  const st = p.fields("set", rawSet, SET_KEYS, ["index", "deleteAllModels", "atomic"]);
  const parts = own(st, "parts");
  const emptyStamp = own(st, "emptyStamp");
  return Object.freeze({
    index: p.ident("set.index", own(st, "index")),
    parts: parts === undefined ? null : p.ident("set.parts", parts),
    columns: p.columnMap("set.columns", own(st, "columns")),
    deleteAllModels: p.bool("set.deleteAllModels", own(st, "deleteAllModels")),
    atomic: p.bool("set.atomic", own(st, "atomic")),
    emptyStamp: emptyStamp === undefined ? null : p.sql("set.emptyStamp", emptyStamp),
  });
}

function parseVector(p: TableParser, f: Fields): VectorTable["vector"] {
  const v = p.fields("vector", own(f, "vector"), VECTOR_KEYS, [...VECTOR_KEYS]);
  return Object.freeze({
    column: p.ident("vector.column", own(v, "column")),
    type: p.oneOf("vector.type", own(v, "type"), ["vector", "halfvec"] as const),
    dims: bounded(p.refuse, `${p.at}vector.dims`, own(v, "dims"), 1, 16_000),
  });
}

/** An array of 1 to 4 entries, each parsed by `each`; INVALID naming `path` otherwise. */
function upToFour<T>(
  p: TableParser,
  path: string,
  raw: unknown,
  expected: string,
  each: (path: string, value: unknown) => T,
): readonly T[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) throw p.invalid(path, expected, raw);
  return Object.freeze(raw.map((e: unknown, i) => each(`${path}[${i}]`, e)));
}

function parseSource(p: TableParser, f: Fields): VectorTable["source"] {
  const src = p.fields("source", own(f, "source"), SOURCE_KEYS, [...SOURCE_KEYS]);
  // A FROM clause names tables, which need not be qualified; its alias is.
  const from = p.sql("source.from", own(src, "from"), false);
  const alias = p.ident("source.alias", own(src, "alias"));
  if (RESERVED_ALIASES.includes(alias)) {
    throw p.invalid("source.alias", "an alias other than the reserved w and v", alias);
  }
  const key = upToFour(
    p,
    "source.key",
    own(src, "key"),
    "an array of 1 to 4 SQL expressions",
    (at, e) => p.sql(at, e),
  );
  const keyTypes = upToFour(
    p,
    "source.keyTypes",
    own(src, "keyTypes"),
    "an array of 1 to 4 column types",
    (at, t) => p.columnType(at, t),
  );
  const live = p.sql("source.live", own(src, "live"));
  return Object.freeze({ from, alias, key, keyTypes, live });
}

/** Refuses a modelPattern that does not compile, or that a literalsInBody function cannot read. */
function checkModelPattern(
  p: TableParser,
  kind: "literalsInBody" | "modelInKey",
  pattern: unknown,
): void {
  if (pattern === undefined) {
    if (kind === "modelInKey") throw p.refuse.required(`${p.at}hashFunction.modelPattern`);
    return;
  }
  const groups = captureGroups(pattern);
  if (groups === null) {
    throw p.invalid("hashFunction.modelPattern", "a regular expression that compiles", pattern);
  }
  if (kind === "literalsInBody" && groups !== 1) {
    throw p.invalid(
      "hashFunction.modelPattern",
      "a regular expression with exactly one capture group",
      pattern,
    );
  }
}

function parseHashFunction(p: TableParser, rawFn: unknown): VectorTable["hashFunction"] {
  if (rawFn === undefined) return null;
  const h = p.fields("hashFunction", rawFn, HASH_FUNCTION_KEYS, ["kind", "signature"]);
  const kind = p.oneOf("hashFunction.kind", own(h, "kind"), [
    "literalsInBody",
    "modelInKey",
  ] as const);
  const signature = own(h, "signature");
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) {
    throw p.invalid(
      "hashFunction.signature",
      "a function signature like schema.name(text,text) in lowercase",
      signature,
    );
  }
  const pattern = own(h, "modelPattern");
  checkModelPattern(p, kind, pattern);
  return kind === "modelInKey"
    ? Object.freeze({ kind, signature, modelPattern: pattern as string })
    : Object.freeze({
        kind,
        signature,
        modelPattern: pattern === undefined ? null : (pattern as string),
      });
}

function parseCeiling(p: TableParser, f: Fields): VectorTable["ceiling"] {
  const c = p.fields("ceiling", own(f, "ceiling"), CEILING_KEYS, ["cap"]);
  const flag = own(c, "overrideFlag");
  if (flag !== undefined && (typeof flag !== "string" || !FLAG.test(flag))) {
    throw p.invalid("ceiling.overrideFlag", "a flag matching --[a-z0-9-]{1,63}", flag);
  }
  return Object.freeze({
    cap: bounded(p.refuse, `${p.at}ceiling.cap`, own(c, "cap"), 1, 10_000_000),
    overrideFlag: flag === undefined ? null : (flag as string),
  });
}

/** The fields parsed, before the shape rules that tie them together. */
type ParsedTable = Omit<VectorTable, "name" | "table">;

/** The shape rules for a set table, or for a single-row one (contract §2). */
function checkSetShape(p: TableParser, t: ParsedTable, f: Fields): void {
  if (t.set !== null) {
    if (t.modelMatch !== "join")
      throw p.invalid("modelMatch", '"join" on a set table', t.modelMatch);
    const rawColumns = own(f, "columns");
    if (rawColumns !== undefined) {
      throw p.invalid("columns", "absent on a set table (use set.columns)", rawColumns);
    }
    if (t.conflict !== null)
      throw p.invalid("conflict", "absent on a set table", own(f, "conflict"));
    return;
  }
  if (t.stamps.chunking !== null) {
    throw p.invalid("stamps.chunking", "absent on a single-row table (no set)", t.stamps.chunking);
  }
  if (t.conflict === null) throw p.refuse.required(`${p.at}conflict`);
  if (t.modelMatch === "join" && !t.conflict.includes(t.stamps.model)) {
    throw p.invalid(
      "conflict",
      `a list including the model stamp column ${t.stamps.model} when modelMatch is "join"`,
      own(f, "conflict"),
    );
  }
}

/** Shape (contract §2), after every field parsed. */
function checkShape(p: TableParser, t: ParsedTable, f: Fields, sliceChunking: string | null): void {
  const src = own(f, "source") as Fields;
  if (t.source.key.length !== t.key.length) {
    throw p.invalid(
      "source.key",
      `${t.key.length} expression(s), one per key column`,
      own(src, "key"),
    );
  }
  if (t.source.keyTypes.length !== t.key.length) {
    throw p.invalid(
      "source.keyTypes",
      `${t.key.length} type(s), one per key column`,
      own(src, "keyTypes"),
    );
  }
  if (t.chunkingScope !== null) {
    const rawScope = own(f, "chunkingScope");
    if (t.stamps.chunking === null) {
      throw p.invalid("chunkingScope", "absent unless stamps.chunking is declared", rawScope);
    }
    if (sliceChunking === null) {
      throw p.invalid("chunkingScope", "absent while the slice's chunking is null", rawScope);
    }
    if (t.set === null) throw p.invalid("chunkingScope", "absent unless set is declared", rawScope);
  }
  checkSetShape(p, t, f);
  if (t.hashFunction !== null && t.expectedHash === null) {
    throw p.refuse.required(`${p.at}expectedHash`);
  }
}

/** Refuses a column name the table uses twice, in declaration order. */
function checkUniqueColumns(p: TableParser, t: ParsedTable): void {
  const seen = new Set<string>();
  const unique = (path: string, col: string | null) => {
    if (col === null) return;
    if (seen.has(col)) throw p.invalid(path, "a column name used once across the table", col);
    seen.add(col);
  };
  t.key.forEach((k, i) => {
    unique(`key[${i}]`, k);
  });
  unique("stamps.model", t.stamps.model);
  unique("stamps.hash", t.stamps.hash);
  unique("stamps.chunking", t.stamps.chunking);
  if (t.set !== null) {
    unique("set.index", t.set.index);
    unique("set.parts", t.set.parts);
    for (const col of Object.keys(t.set.columns)) unique(`set.columns.${col}`, col);
  }
  unique("vector.column", t.vector.column);
  for (const col of Object.keys(t.columns)) unique(`columns.${col}`, col);
  t.refreshOnWrite.forEach((c, i) => {
    unique(`refreshOnWrite[${i}]`, c);
  });
}

function parseTable(
  name: string,
  raw: unknown,
  schema: string,
  sliceChunking: string | null,
): VectorTable {
  const p = new TableParser(name);
  const at = p.at;
  const f = p.refuse.record(`tables.${name}`, raw);
  p.refuse.refuseUnknownKeys(f, TABLE_KEYS, at);
  for (const key of TABLE_REQUIRED) {
    if (own(f, key) === undefined) throw p.refuse.required(`${at}${key}`);
  }
  const rawTable = p.refuse.record(`${at}table`, own(f, "table"));
  if (own(rawTable, "name") === undefined) throw p.refuse.required(`${at}table.name`);
  const table = tableRef(p.refuse, rawTable, at, schema, "");

  // Values, in the order a refusal names them.
  const key = p.idents("key", own(f, "key"), 1, 4);
  const modelMatch = p.oneOf("modelMatch", own(f, "modelMatch"), ["join", "reason"] as const);
  const stamps = parseStamps(p, f);
  const set = parseSet(p, own(f, "set"));
  const rawScope = own(f, "chunkingScope");
  const chunkingScope =
    rawScope === undefined
      ? null
      : p.oneOf("chunkingScope", rawScope, ["stamped", "multiRow"] as const);
  const vector = parseVector(p, f);
  const columns = p.columnMap("columns", own(f, "columns"));
  const rawConflict = own(f, "conflict");
  const conflict = rawConflict === undefined ? null : p.idents("conflict", rawConflict, 1, 8);
  const rawRefresh = own(f, "refreshOnWrite");
  const refreshOnWrite =
    rawRefresh === undefined ? Object.freeze([]) : p.idents("refreshOnWrite", rawRefresh, 1, 8);
  const source = parseSource(p, f);
  const rawExpected = own(f, "expectedHash");
  const expectedHash = rawExpected === undefined ? null : p.sql("expectedHash", rawExpected);
  const hashFunction = parseHashFunction(p, own(f, "hashFunction"));
  const ceiling = parseCeiling(p, f);

  const parsed: ParsedTable = {
    key,
    modelMatch,
    stamps,
    set,
    chunkingScope,
    vector,
    columns,
    conflict,
    refreshOnWrite,
    source,
    expectedHash,
    hashFunction,
    ceiling,
  };
  checkShape(p, parsed, f, sliceChunking);
  checkUniqueColumns(p, parsed);

  return Object.freeze({
    name,
    table,
    key,
    modelMatch,
    stamps,
    set,
    chunkingScope,
    vector,
    columns,
    conflict,
    refreshOnWrite,
    source,
    expectedHash,
    hashFunction,
    ceiling,
  });
}

/** How many capture groups `pattern` has, or null when it does not compile. */
function captureGroups(pattern: unknown): number | null {
  if (typeof pattern !== "string") return null;
  try {
    // An alternation with the empty string always matches, so the match
    // array's length counts the groups.
    return (new RegExp(`${pattern}|`).exec("") as RegExpExecArray).length - 1;
  } catch {
    return null;
  }
}

/**
 * Parses the embed slice into a frozen, branded object. Refuses
 * (ERR_ROOTSTOCK_EMBED_CONFIG, naming the table and the field path) in the
 * shared order: unknown keys, then required fields, then values, then the
 * shape rules that tie fields together. A table's schema defaults to
 * `defaults.schema`, else "public".
 */
export function embedSlice(input: EmbedInput, defaults?: { schema?: string }): EmbedSlice {
  const refuse = refusalsFor();
  const f: Fields = isRecord(input) ? input : {};
  refuse.refuseUnknownKeys(f, KEYS, "");
  for (const key of KEYS) {
    if (own(f, key) === undefined) throw refuse.required(key);
  }
  const model = own(f, "model");
  if (typeof model !== "string" || !MODEL.test(model)) {
    throw refuse.invalid("model", "a model matching [A-Za-z0-9_./:-]{1,128}", model);
  }
  const chunking = own(f, "chunking");
  if (chunking !== null && (typeof chunking !== "string" || !CHUNKING.test(chunking))) {
    throw refuse.invalid("chunking", "null or a version matching [A-Za-z0-9_.:-]{1,128}", chunking);
  }
  const tables = refuse.record("tables", own(f, "tables"));
  const names = Object.keys(tables);
  if (names.length < 1 || names.length > 16) {
    throw refuse.invalid("tables", "an object of 1 to 16 tables", names.length);
  }
  const schema = defaults?.schema ?? "public";
  const parsed = names.map((name) => {
    if (!NAME.test(name)) {
      throw refuse.invalid(
        `tables.${name}`,
        "keyed by a name matching [a-z0-9][a-z0-9_.:-]{0,63}",
        name,
      );
    }
    return [name, parseTable(name, tables[name], schema, chunking as string | null)] as const;
  });
  return brand.mark(
    Object.freeze({
      model,
      chunking: chunking as string | null,
      tables: Object.freeze(Object.fromEntries(parsed)),
    }) as unknown as EmbedSlice,
  );
}

/** Refuses any slice `embedSlice` did not return, naming the caller. */
export function assertEmbedSlice(fn: string, value: unknown): asserts value is EmbedSlice {
  brand.assert(fn, value);
}

/** The table `name` declares, after the brand check; INPUT naming `call` otherwise. */
export function vectorTable(call: string, slice: EmbedSlice, name: string): VectorTable {
  assertEmbedSlice(call, slice);
  const table = typeof name === "string" ? own(slice.tables, name) : undefined;
  if (table === undefined) {
    throw refusals.input(
      call,
      String(name),
      "name",
      `a table the embed slice declares (${Object.keys(slice.tables).join(", ")})`,
      name,
    );
  }
  return table;
}
