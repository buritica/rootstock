// The stale rule as one SQL text (contract §3, G3): a LEFT JOIN anchoring one
// vector row per source row, and the reasons that row is stale. Identifiers
// are quoted; the model and chunking are inlined as literals (their parser
// rules exclude quotes and backslashes); there are no placeholders.

import { quoteIdentifier, quoteTable } from "../internal/slice.ts";
import { refusals } from "./errors.ts";
import { type EmbedSlice, type VectorTable, vectorTable } from "./slice.ts";

export type StaleReason =
  | "missing"
  | "hashDrift"
  | "modelDrift"
  | "chunkingDrift"
  | "incomplete"
  | "unstamped";

/** Every reason, in the order `where` ORs them. */
export const STALE_REASONS: readonly StaleReason[] = Object.freeze([
  "missing",
  "hashDrift",
  "modelDrift",
  "chunkingDrift",
  "incomplete",
  "unstamped",
]);

export interface StaleSql {
  /** LEFT JOIN anchoring one vector row per source row. */
  join: string;
  /** OR of the present reasons, parenthesised. */
  where: string;
  /** Only the reasons this table and opts can have. */
  reasons: Readonly<Partial<Record<StaleReason, string>>>;
}

/** The vector table's alias in every statement. */
export const V = '"v"';
/** The vector table's alias inside correlated subqueries. */
export const W = '"w"';

/** `'<text>'`: only for the model and chunking, whose rules exclude quotes and backslashes. */
export function literal(text: string): string {
  return `'${text}'`;
}

/** `<alias>."<column>"`. */
export function col(alias: string, column: string): string {
  return `${alias}.${quoteIdentifier(column)}`;
}

/** The quoted vector table. */
export function tableSql(t: VectorTable): string {
  return quoteTable(t.table);
}

/** `a."k1" = b1 AND a."k2" = b2 …` for the key columns against `rhs[i]`. */
export function keyMatch(alias: string, t: VectorTable, rhs: readonly string[]): string {
  return t.key.map((k, i) => `${col(alias, k)} = ${rhs[i]}`).join(" AND ");
}

/** The source key expressions, each parenthesised. */
export function sourceKey(t: VectorTable): readonly string[] {
  return t.source.key.map((e) => `(${e})`);
}

/** `(<expectedHash>)`; the caller checked there is one. */
function expected(t: VectorTable): string {
  return `(${t.expectedHash as string})`;
}

/** `(<emptyStamp>)`, or null when the set records none. */
export function emptyStamp(t: VectorTable): string | null {
  return t.set?.emptyStamp == null ? null : `(${t.set.emptyStamp})`;
}

/** `"w"` rows of the same key and model as the anchor `"v"`. */
function sameSet(t: VectorTable): string {
  return `${keyMatch(
    W,
    t,
    t.key.map((k) => col(V, k)),
  )} AND ${col(W, t.stamps.model)} = ${col(V, t.stamps.model)}`;
}

/** The `hash` option as resolved: refuses "expression" on a table without an expected hash. */
export function hashMode(call: string, t: VectorTable, hash: unknown): "expression" | "none" {
  if (hash === undefined) return t.expectedHash === null ? "none" : "expression";
  if (hash !== "expression" && hash !== "none") {
    throw refusals.input(call, t.name, "opts.hash", '"expression" or "none"', hash);
  }
  if (hash === "expression" && t.expectedHash === null) {
    throw refusals.input(
      call,
      t.name,
      "opts.hash",
      '"none" on a table without an expectedHash',
      hash,
    );
  }
  return hash;
}

/** The predicate for a resolved table (census and the kit build on it). */
export function staleSql(slice: EmbedSlice, t: VectorTable, hash: "expression" | "none"): StaleSql {
  const T = tableSql(t);
  const k1 = col(V, t.key[0] as string);
  const model = literal(slice.model);
  const X = emptyStamp(t);
  const on = [keyMatch(V, t, sourceKey(t))];
  if (t.modelMatch === "join") on.push(`${col(V, t.stamps.model)} = ${model}`);
  if (t.set !== null) on.push(`${col(V, t.set.index)} = 0`);
  const join = `LEFT JOIN ${T} ${V} ON ${on.join(" AND ")}`;

  const reasons: Partial<Record<StaleReason, string>> = {};
  reasons.missing = X === null ? `${k1} IS NULL` : `${k1} IS NULL AND ${X} IS NULL`;
  if (hash === "expression") {
    const E = expected(t);
    const stored = `(${k1} IS NOT NULL AND ${col(V, t.stamps.hash)} IS DISTINCT FROM ${E})`;
    const empty =
      X === null ? "" : ` OR (${k1} IS NULL AND ${X} IS NOT NULL AND ${X} IS DISTINCT FROM ${E})`;
    reasons.hashDrift = `${E} IS NOT NULL AND (${stored}${empty})`;
  }
  if (t.modelMatch === "reason") {
    reasons.modelDrift = `${k1} IS NOT NULL AND ${col(V, t.stamps.model)} IS DISTINCT FROM ${model}`;
  }
  if (t.chunkingScope !== null) {
    const c = col(V, t.stamps.chunking as string);
    const stamped = `${c} IS NOT NULL AND ${c} <> ${literal(slice.chunking as string)}`;
    reasons.chunkingDrift =
      t.chunkingScope === "stamped"
        ? stamped
        : `${stamped} AND (SELECT count(*) FROM ${T} ${W} WHERE ${sameSet(t)}) > 1`;
  }
  if (t.set !== null) {
    if (t.set.parts !== null) {
      reasons.incomplete = `${k1} IS NOT NULL AND ${col(V, t.set.parts)} <> (SELECT count(*) FROM ${T} ${W} WHERE ${sameSet(t)} AND ${col(W, t.stamps.hash)} IS NOT DISTINCT FROM ${col(V, t.stamps.hash)})`;
    } else {
      const h = col(W, t.stamps.hash);
      reasons.incomplete = `${k1} IS NOT NULL AND (SELECT count(*) <> max(${col(W, t.set.index)}) + 1 OR count(DISTINCT ${h}) + count(*) FILTER (WHERE ${h} IS NULL) > 1 FROM ${T} ${W} WHERE ${sameSet(t)})`;
    }
  }
  reasons.unstamped = `${k1} IS NOT NULL AND ${col(V, t.stamps.hash)} IS NULL`;

  const present = STALE_REASONS.filter((r) => reasons[r] !== undefined);
  const where = `(${present.map((r) => `(${reasons[r]})`).join(" OR ")})`;
  const ordered = Object.fromEntries(present.map((r) => [r, reasons[r] as string]));
  return Object.freeze({ join, where, reasons: Object.freeze(ordered) });
}

/**
 * The stale rule for table `name` (G3). The caller's candidate SELECT is
 * `… FROM <source.from> <join> WHERE <source.live> AND <its own filters> AND
 * (<where> or the reasons it chooses)`. `hash` defaults to "expression" when
 * the table has an expectedHash, else "none".
 */
export function stalePredicate(
  slice: EmbedSlice,
  name: string,
  opts?: { hash?: "expression" | "none" },
): StaleSql {
  const t = vectorTable("stalePredicate", slice, name);
  return staleSql(slice, t, hashMode("stalePredicate", t, opts?.hash));
}
