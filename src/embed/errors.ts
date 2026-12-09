import { codeIn, q } from "../internal/slice.ts";

const CODES = [
  "ERR_ROOTSTOCK_EMBED_INPUT",
  "ERR_ROOTSTOCK_EMBED_CONFIG",
  "ERR_ROOTSTOCK_EMBED_COLUMN",
  "ERR_ROOTSTOCK_EMBED_FUNCTION",
  "ERR_ROOTSTOCK_EMBED_VECTOR",
  "ERR_ROOTSTOCK_EMBED_CEILING",
  "ERR_ROOTSTOCK_EMBED_PARTIAL",
] as const;
export type EmbedErrorCode = (typeof CODES)[number];
const CODE_SET: ReadonlySet<EmbedErrorCode> = new Set(CODES);

/** The fields a refusal carries besides its text, per code (contract §8). */
export interface EmbedErrorFields {
  /** COLUMN: the column checked; `database` is its type there, null when it is missing. */
  readonly column?: string;
  readonly database?: string | null;
  readonly expected?: string;
  /** FUNCTION. */
  readonly signature?: string;
  readonly hasModel?: boolean;
  readonly hasDims?: boolean;
  readonly databaseModel?: string | null;
  /** CEILING. */
  readonly index?: number;
  readonly storedRows?: number;
  readonly cap?: number;
  /** PARTIAL. */
  readonly written?: number;
  readonly rows?: number;
}

/** An embed refusal. Branch on `code`, never on the text. */
export class RootstockEmbedError extends Error {
  override readonly name = "RootstockEmbedError";
  readonly code: EmbedErrorCode;
  /** The slice's name for the vector table, when the refusal is about one. */
  readonly table?: string;
  /** The text after "rootstock embed: ". */
  readonly detail: string;
  readonly column?: string;
  readonly database?: string | null;
  readonly expected?: string;
  readonly signature?: string;
  readonly hasModel?: boolean;
  readonly hasDims?: boolean;
  readonly databaseModel?: string | null;
  readonly index?: number;
  readonly storedRows?: number;
  readonly cap?: number;
  readonly written?: number;
  readonly rows?: number;

  constructor(
    code: EmbedErrorCode,
    detail: string,
    table: string | undefined,
    fields: EmbedErrorFields = {},
  ) {
    super(`rootstock embed: ${detail}`);
    this.code = code;
    this.detail = detail;
    if (table !== undefined) this.table = table;
    Object.assign(this, fields);
  }
}

/** The code of an embed refusal, by `code` (survives two module copies), or undefined. */
export function embedErrorCode(err: unknown): EmbedErrorCode | undefined {
  return codeIn(CODE_SET, err);
}

interface DbTable {
  readonly schema: string;
  readonly name: string;
}

/**
 * The frozen texts (contract §8), one builder per text. No text carries a
 * vector value, source text or a bound value.
 */
export const refusals = {
  /** `<call>(<table>): <field> must be <rule> — got <value>`. */
  input: (call: string, table: string, field: string, rule: string, value: unknown) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_INPUT",
      `${call}(${table}): ${field} must be ${rule} — got ${q(value)}`,
      table,
    ),
  /** `embed.<path>: <rule> — got <value>`; `path` starts at the slice (`tables.<table>.<field>`). */
  config: (path: string, rule: string, value: unknown, table?: string) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_CONFIG",
      `embed.${path}: ${rule} — got ${q(value)}`,
      table,
    ),
  columnType: (table: string, db: DbTable, column: string, database: string, expected: string) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_COLUMN",
      `${db.schema}.${db.name}.${column} is ${database} in the database, but this code writes ${expected}. Nothing was written. Migrate the column or fix the slice.`,
      table,
      { column, database, expected },
    ),
  columnMissing: (table: string, db: DbTable, column: string, expected: string) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_COLUMN",
      `${db.schema}.${db.name} has no column ${column}. Nothing was written.`,
      table,
      { column, database: null, expected },
    ),
  functionLiterals: (table: string, f: FunctionFields, model: string, dims: number) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_FUNCTION",
      `${f.signature} in the database does not hash with model "${model}" and dims ${dims} (has model: ${f.hasModel}, has dims: ${f.hasDims}). Every vector written now would read as stale once that is fixed. Nothing was written.`,
      table,
      f,
    ),
  functionModelInKey: (table: string, f: FunctionFields, db: DbTable, modelColumn: string) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_FUNCTION",
      `${f.signature} carries a model literal, or ${db.schema}.${db.name}'s primary key lacks ${modelColumn}: a model bump would rewrite rows instead of starting new ones. Nothing was written.`,
      table,
      f,
    ),
  functionMissing: (table: string, f: FunctionFields) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_FUNCTION",
      `${f.signature} does not exist. Nothing was written.`,
      table,
      f,
    ),
  vectorLength: (table: string, row: number, length: number, dims: number) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_VECTOR",
      `${table} row ${row}: vector has ${length} dimensions, expected ${dims}`,
      table,
    ),
  vectorElement: (table: string, row: number, element: number) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_VECTOR",
      `${table} row ${row}: element ${element} is not a finite number`,
      table,
    ),
  ceiling: (table: string, index: number, storedRows: number, cap: number, flag: string | null) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_CEILING",
      `${table}: candidate ${index} alone holds ${storedRows} stored rows, over the ceiling of ${cap}, so no run can rewrite it. Nothing was written. Check its rows; if it is genuine, raise the ceiling in a deliberate commit${flag === null ? "" : `, or pass ${flag}`}.`,
      table,
      { index, storedRows, cap },
    ),
  partial: (table: string, written: number, rows: number) =>
    new RootstockEmbedError(
      "ERR_ROOTSTOCK_EMBED_PARTIAL",
      `${table}: the guarded insert landed ${written} of ${rows} rows; it is all-or-nothing by construction, so the driver or the statement is not what this code expects`,
      table,
      { written, rows },
    ),
};

/** What a function guard found (contract §6); carried by its event and its error. */
export interface FunctionFields {
  readonly signature: string;
  readonly hasModel: boolean;
  readonly hasDims: boolean;
  readonly databaseModel: string | null;
}
