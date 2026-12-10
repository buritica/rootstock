// The census (contract §4, G6): candidates counted by reason, read-only, in
// one snapshot, without spending anything.

import type { Transactor } from "../db/index.ts";
import { isRecord, own } from "../internal/slice.ts";
import { refusals } from "./errors.ts";
import { type EmbedEvent, emitter } from "./events.ts";
import {
  col,
  hashMode,
  keyMatch,
  literal,
  type StaleReason,
  sourceKey,
  staleSql,
  tableSql,
  V,
  W,
} from "./predicate.ts";
import {
  E_RAW_SQL,
  type EmbedSlice,
  isRawSql,
  NAME,
  type VectorTable,
  vectorTable,
} from "./slice.ts";

export interface CensusOptions {
  hash?: "expression" | "none";
  /** Raw SQL text (the slice's raw-text rules); ANDed after source.live. */
  where?: string;
  /** A label on the result and event (e.g. a surface); matches [a-z0-9][a-z0-9_.:-]{0,63}. */
  scope?: string;
  /** Counts computed outside SQL, merged under their own keys. */
  extra?: Readonly<Record<string, number>>;
  onEvent?: (e: EmbedEvent) => void;
}

export interface Census {
  table: string;
  scope: string | null;
  /** Source rows where source.live (and `where`) hold. */
  qualifying: number;
  reasons: Readonly<Partial<Record<StaleReason, number>>>;
  extra: Readonly<Record<string, number>>;
  /** Rows where the predicate's `where` holds; excludes `extra`. */
  candidates: number;
  /** Rows the guarded delete would remove for those keys (every model when deleteAllModels, else the current model's). */
  candidateStoredRows: number;
  /** Every row of the vector table; `where` does not scope it. */
  storedRows: number;
  storedByModel: Readonly<Record<string, number>>;
}

const OPTION_KEYS: ReadonlySet<string> = new Set(["hash", "where", "scope", "extra", "onEvent"]);
const EXTRA_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
const CALL = "census";

/**
 * The rows a rewrite of one candidate removes: its rows under every model
 * when the table's delete spans models (deleteAllModels, or a single-row
 * table whose model is not part of its key), else under the current model.
 */
function storedRowsFilter(slice: EmbedSlice, t: VectorTable, alias: string): string {
  const everyModel = t.set === null ? t.modelMatch === "reason" : t.set.deleteAllModels;
  return everyModel ? "" : ` AND ${col(alias, t.stamps.model)} = ${literal(slice.model)}`;
}

/** A count as a safe integer, or INPUT when it is past 2^53 - 1. */
function toCount(t: VectorTable, field: string, raw: unknown): number {
  const n = BigInt(String(raw ?? 0));
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw refusals.input(CALL, t.name, field, "at most 2^53 - 1", String(n));
  }
  return Number(n);
}

/** `opts.extra`, checked: names matching EXTRA_KEY, values non-negative safe integers. */
function parseExtra(table: VectorTable, rawExtra: unknown): Record<string, number> {
  const extra: Record<string, number> = {};
  if (rawExtra === undefined) return extra;
  if (!isRecord(rawExtra))
    throw refusals.input(CALL, table.name, "opts.extra", "an object", rawExtra);
  for (const [k, v] of Object.entries(rawExtra)) {
    if (!EXTRA_KEY.test(k)) {
      throw refusals.input(
        CALL,
        table.name,
        "opts.extra",
        "keyed by names matching [A-Za-z0-9_.:-]{1,64}",
        k,
      );
    }
    if (!Number.isSafeInteger(v) || (v as number) < 0) {
      throw refusals.input(CALL, table.name, `opts.extra.${k}`, "a non-negative safe integer", v);
    }
    extra[k] = v as number;
  }
  return extra;
}

/** The census options, checked in the order a refusal names them. */
function censusOptions(table: VectorTable, opts: CensusOptions | undefined) {
  const o: Record<string, unknown> = opts === undefined ? {} : (opts as Record<string, unknown>);
  if (!isRecord(o)) throw refusals.input(CALL, table.name, "opts", "an object", opts);
  for (const key of Object.keys(o)) {
    if (!OPTION_KEYS.has(key)) throw refusals.input(CALL, table.name, `opts.${key}`, "absent", key);
  }
  const hash = hashMode(CALL, table, own(o, "hash"));
  const where = own(o, "where");
  if (where !== undefined && !isRawSql(where, true)) {
    throw refusals.input(CALL, table.name, "opts.where", E_RAW_SQL, where);
  }
  const scope = own(o, "scope");
  if (scope !== undefined && (typeof scope !== "string" || !NAME.test(scope))) {
    throw refusals.input(
      CALL,
      table.name,
      "opts.scope",
      "a name matching [a-z0-9][a-z0-9_.:-]{0,63}",
      scope,
    );
  }
  const extra = parseExtra(table, own(o, "extra"));
  const onEvent = own(o, "onEvent");
  if (onEvent !== undefined && typeof onEvent !== "function") {
    throw refusals.input(CALL, table.name, "opts.onEvent", "a function", onEvent);
  }
  return {
    hash,
    where: where as string | undefined,
    scope: (scope as string | undefined) ?? null,
    extra,
    onEvent: onEvent as CensusOptions["onEvent"],
  };
}

/**
 * Counts table `name`'s candidates by reason (G6). Both statements run in
 * one REPEATABLE READ, READ ONLY transaction, so they see one snapshot and
 * cannot write. No lock is taken. Emits `embed.census`.
 */
export async function census(
  t: Transactor,
  slice: EmbedSlice,
  name: string,
  opts?: CensusOptions,
): Promise<Census> {
  const table = vectorTable(CALL, slice, name);
  const { hash, where, scope, extra, onEvent } = censusOptions(table, opts);

  const stale = staleSql(slice, table, hash);
  const present = Object.keys(stale.reasons) as StaleReason[];
  const T = tableSql(table);
  const stored = `(SELECT count(*) FROM ${T} ${W} WHERE ${keyMatch(W, table, sourceKey(table))}${storedRowsFilter(slice, table, W)})`;
  const inner = [
    `${stale.where} AS "stale"`,
    ...present.map((r, i) => `(${stale.reasons[r]}) AS "r${i}"`),
    `CASE WHEN ${stale.where} THEN ${stored} ELSE 0 END AS "stored"`,
  ];
  const filter = `(${table.source.live})${where === undefined ? "" : ` AND (${where})`}`;
  const counts = [
    `count(*)::text AS "qualifying"`,
    `(count(*) FILTER (WHERE "census"."stale"))::text AS "candidates"`,
    ...present.map((_, i) => `(count(*) FILTER (WHERE "census"."r${i}"))::text AS "r${i}"`),
    `(coalesce(sum("census"."stored") FILTER (WHERE "census"."stale"), 0))::text AS "candidate_stored"`,
  ];
  const countSql = `SELECT ${counts.join(", ")} FROM (SELECT ${inner.join(", ")} FROM ${table.source.from} ${stale.join} WHERE ${filter}) AS "census"`;
  const storedSql = `SELECT ${col(V, table.stamps.model)}::text AS "model", count(*)::text AS "n" FROM ${T} ${V} GROUP BY 1 ORDER BY 1`;

  const [row, byModel] = await t.begin(async (tx) => {
    await tx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const a = await tx.unsafe<Record<string, unknown>>(countSql);
    const b = await tx.unsafe<{ model: string | null; n: string }>(storedSql);
    return [a[0] ?? {}, b] as const;
  });

  const reasons: Partial<Record<StaleReason, number>> = {};
  present.forEach((r, i) => {
    reasons[r] = toCount(table, `reasons.${r}`, row[`r${i}`]);
  });
  const storedByModel: Record<string, number> = {};
  let storedRows = 0;
  for (const m of byModel) {
    const n = toCount(table, "storedRows", m.n);
    storedByModel[String(m.model)] = n;
    storedRows += n;
  }
  const result: Census = Object.freeze({
    table: table.name,
    scope,
    qualifying: toCount(table, "qualifying", row.qualifying),
    reasons: Object.freeze(reasons),
    extra: Object.freeze(extra),
    candidates: toCount(table, "candidates", row.candidates),
    candidateStoredRows: toCount(table, "candidateStoredRows", row.candidate_stored),
    storedRows: toCount(table, "storedRows", storedRows),
    storedByModel: Object.freeze(storedByModel),
  });
  emitter(onEvent)({ name: "embed.census", ...result });
  return result;
}
