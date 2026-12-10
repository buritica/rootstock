// The conformance kit (contract §10): DB-backed cases a consumer runs against
// its own vector tables, on a throwaway database of its own, through a
// Transactor over it. Cases commit, seed fresh keys and scope every assertion
// to the keys they seeded. Rows are synthetic; vectors are `dims` copies of a
// constant.

import type { Sql, Transactor } from "../db/index.ts";
import { census } from "./census.ts";
import { embedErrorCode } from "./errors.ts";
import { assertVectorColumn, checkVectorColumn } from "./guards.ts";
import { col, type StaleReason, sourceKey, staleSql, tableSql, W } from "./predicate.ts";
import {
  assertEmbedSlice,
  type EmbedSlice,
  type Scalar,
  type VectorTable,
  vectorTable,
} from "./slice.ts";
import {
  anchorStamp,
  guardedReplaceSet,
  guardedUpsertRow,
  Statement,
  sourceRow,
  vectorKey,
  type WriteGuard,
  type WriteResult,
} from "./write.ts";

/** One raw vector row `seedRaw` inserts; unset fields are the fixture's choice. */
export interface RawRow {
  index?: number;
  model?: string;
  hash?: string | null;
  chunking?: string | null;
  parts?: number;
}

export interface ConformanceFixture {
  /**
   * A qualifying source row and the hash the repo would stamp for it. Its
   * empty-set stamp (when the table records one) must be NULL.
   */
  seed(sql: Sql): Promise<{ key: Scalar[]; hash: string }>;
  /** Its expected hash changes (expression tables). */
  mutate(sql: Sql, key: readonly Scalar[]): Promise<void>;
  /** It stops qualifying. */
  retire(sql: Sql, key: readonly Scalar[]): Promise<void>;
  /** NOT NULL per-row values for writes: the table's `columns` (or `set.columns`), exactly. */
  rowColumns(index: number): Readonly<Record<string, Scalar>>;
  /** Inserts vector rows for `key` as given, with the fixture's own values for its other columns. */
  seedRaw(sql: Sql, key: readonly Scalar[], rows: readonly RawRow[]): Promise<void>;
  /** The reasons this schema can hold. */
  reasons: readonly StaleReason[];
}

export interface ConformanceCase {
  name: string;
  run(t: Transactor): Promise<void>;
}

function check(cond: boolean, message: string): void {
  if (!cond) throw new Error(`embed conformance: ${message}`);
}

/** A key value as an SQL literal of its source key type. */
function literalOf(value: Scalar, type: string): string {
  if (value === null) return `NULL::${type}`;
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'::${type}`;
  return `${String(value)}::${type}`;
}

/** A census `where` naming exactly `keys`. */
function keysWhere(t: VectorTable, keys: readonly (readonly Scalar[])[]): string {
  const sk = sourceKey(t);
  const one = (key: readonly Scalar[]) =>
    `(${sk.map((e, i) => `${e} = ${literalOf(key[i] as Scalar, t.source.keyTypes[i] as string)}`).join(" AND ")})`;
  return `(${keys.map(one).join(" OR ")})`;
}

const keyText = (key: readonly Scalar[]) => key.map((v) => String(v)).join("|");

interface Stored {
  model: string | null;
  hash: string | null;
  chunking: string | null;
  index: number | null;
}

/**
 * Cases for table `name` against `fixture`. Pass a transactor whose pool has
 * at least two connections for `priorStamp-race` to race for real; on one
 * connection its two writers run one after the other, with the same answer.
 */
export function embedConformanceCases(
  slice: EmbedSlice,
  name: string,
  fixture: ConformanceFixture,
): ConformanceCase[] {
  assertEmbedSlice("embedConformanceCases", slice);
  const t = vectorTable("embedConformanceCases", slice, name);
  const set = t.set;
  const dims = t.vector.dims;
  const T = tableSql(t);
  const vector = () => new Array<number>(dims).fill(0.5);
  const currentChunking = t.stamps.chunking === null ? null : slice.chunking;
  const predicate = staleSql(slice, t, t.expectedHash === null ? "none" : "expression");
  for (const r of fixture.reasons) {
    check(
      predicate.reasons[r] !== undefined,
      `fixture.reasons names ${r}, which ${name}'s predicate cannot have`,
    );
  }

  async function stored(sql: Sql, key: readonly Scalar[]): Promise<Stored[]> {
    const pick = [
      `${col(W, t.stamps.model)}::text AS "model"`,
      `${col(W, t.stamps.hash)}::text AS "hash"`,
      t.stamps.chunking === null
        ? `NULL::text AS "chunking"`
        : `${col(W, t.stamps.chunking)}::text AS "chunking"`,
      set === null ? `NULL::int AS "index"` : `${col(W, set.index)}::int AS "index"`,
    ];
    const s = new Statement();
    return sql.unsafe<Stored>(
      `SELECT ${pick.join(", ")} FROM ${T} ${W} WHERE ${vectorKey(s, t, W, key)} ORDER BY 4, 1`,
      s.params,
    );
  }

  /** The set's anchor stamp as a priorStamp guard compares it. */
  async function anchor(sql: Sql, key: readonly Scalar[]): Promise<string | null> {
    const s = new Statement();
    const stamp = anchorStamp(s, slice, t, key);
    const rows = await sql.unsafe<{ a: string | null }>(
      `SELECT (${stamp})::text AS "a" FROM ${t.source.from} WHERE ${sourceRow(s, t, key)}`,
      s.params,
    );
    return rows[0]?.a ?? null;
  }

  const rowsOf = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ vector: vector(), columns: fixture.rowColumns(i) }));

  function write(
    tx: Transactor,
    key: readonly Scalar[],
    guard: WriteGuard,
    n = 1,
  ): Promise<WriteResult> {
    if (set !== null) {
      return guardedReplaceSet(tx, slice, name, {
        key,
        guard,
        rows: rowsOf(n),
        ...(t.stamps.chunking === null ? {} : { chunking: currentChunking }),
      });
    }
    return guardedUpsertRow(tx, slice, name, {
      key,
      guard: guard as Exclude<WriteGuard, { kind: "priorStamp" }>,
      vector: vector(),
      ...(Object.keys(t.columns).length === 0 ? {} : { columns: fixture.rowColumns(0) }),
      onMissing: "insert",
    });
  }

  /** The guard a writer of this table would use for a fresh key. */
  async function defaultGuard(sql: Sql, key: readonly Scalar[], hash: string): Promise<WriteGuard> {
    if (t.expectedHash !== null) return { kind: "expression", hash };
    if (set?.atomic === true) return { kind: "priorStamp", hash, prior: await anchor(sql, key) };
    return { kind: "exists", hash };
  }

  const atomicSet = set?.atomic === true;
  const n = set === null ? 1 : 2;
  const cases: ConformanceCase[] = [
    {
      name: "writes-stamp",
      async run(tx) {
        const { key, hash } = await fixture.seed(tx.sql);
        const r = await write(tx, key, await defaultGuard(tx.sql, key, hash), n);
        check(
          r.landed && r.written === n,
          `a guarded write of a fresh key landed ${JSON.stringify(r)}`,
        );
        const rows = await stored(tx.sql, key);
        check(rows.length === n, `expected ${n} stored row(s), found ${rows.length}`);
        rows.forEach((row, i) => {
          check(row.model === slice.model, `row ${i} is stamped model ${row.model}`);
          check(row.hash === hash, `row ${i} is stamped hash ${row.hash}, not the written ${hash}`);
          if (t.stamps.chunking !== null) {
            check(row.chunking === currentChunking, `row ${i} is stamped chunking ${row.chunking}`);
          }
          if (set !== null) check(row.index === i, `row ${i} has index ${row.index}`);
        });
        const c = await census(tx, slice, name, { where: keysWhere(t, [key]) });
        check(
          c.qualifying === 1 && c.candidates === 0,
          `the written key is still a candidate: ${JSON.stringify(c.reasons)}`,
        );
      },
    },
  ];
  if (t.expectedHash !== null) {
    cases.push({
      name: "refuses-moved-source",
      async run(tx) {
        const { key, hash } = await fixture.seed(tx.sql);
        await fixture.mutate(tx.sql, key);
        const r = await write(tx, key, { kind: "expression", hash }, n);
        check(
          !r.landed && r.written === 0,
          `a write whose source moved landed ${JSON.stringify(r)}`,
        );
        check((await stored(tx.sql, key)).length === 0, "a refused write left rows");
      },
    });
  }
  cases.push({
    name: "refuses-retired-source",
    async run(tx) {
      const { key, hash } = await fixture.seed(tx.sql);
      const guard = await defaultGuard(tx.sql, key, hash);
      await fixture.retire(tx.sql, key);
      const r = await write(tx, key, guard, n);
      check(
        !r.landed && r.written === 0,
        `a write whose source retired landed ${JSON.stringify(r)}`,
      );
      check((await stored(tx.sql, key)).length === 0, "a refused write left rows");
    },
  });
  if (atomicSet) {
    cases.push(
      {
        name: "priorStamp-cas",
        async run(tx) {
          const { key, hash } = await fixture.seed(tx.sql);
          const prior = await anchor(tx.sql, key);
          check(prior !== hash, "the seed's empty-set stamp already equals its hash");
          const first = await write(tx, key, { kind: "priorStamp", hash, prior }, n);
          check(first.landed, `the first priorStamp write was refused: ${JSON.stringify(first)}`);
          const before = await stored(tx.sql, key);
          const stale = await write(tx, key, { kind: "priorStamp", hash, prior }, 1);
          check(
            !stale.landed && stale.deleted === 0,
            `a write with a stale prior landed ${JSON.stringify(stale)}`,
          );
          const after = await stored(tx.sql, key);
          check(
            JSON.stringify(after) === JSON.stringify(before),
            "a refused atomic write changed the set",
          );
          const next = await write(tx, key, { kind: "priorStamp", hash, prior: hash }, 1);
          check(
            next.landed && next.written === 1,
            `a write with the current prior was refused: ${JSON.stringify(next)}`,
          );
        },
      },
      {
        name: "incomplete-set-is-replaced",
        async run(tx) {
          const { key, hash } = await fixture.seed(tx.sql);
          const raw = (index: number, h: string): RawRow => ({
            index,
            model: slice.model,
            hash: h,
            chunking: currentChunking,
            parts: 3,
          });
          await fixture.seedRaw(tx.sql, key, [raw(0, `${hash}-a`), raw(2, `${hash}-b`)]);
          const prior = await anchor(tx.sql, key);
          check(prior === `${hash}-a`, `the anchor stamp reads ${prior}, not the index-0 row's`);
          const r = await write(tx, key, { kind: "priorStamp", hash, prior }, 2);
          check(
            r.landed && r.written === 2,
            `an incomplete, mixed-hash set was not replaced: ${JSON.stringify(r)}`,
          );
          const rows = await stored(tx.sql, key);
          check(
            rows.length === 2 && rows.every((row, i) => row.index === i && row.hash === hash),
            `the replaced set is ${JSON.stringify(rows)}`,
          );
        },
      },
      {
        name: "priorStamp-race",
        async run(tx) {
          const { key, hash } = await fixture.seed(tx.sql);
          const prior = await anchor(tx.sql, key);
          const results = await Promise.allSettled([
            write(tx, key, { kind: "priorStamp", hash, prior }, n),
            write(tx, key, { kind: "priorStamp", hash, prior }, n),
          ]);
          const thrown = results.filter((r) => r.status === "rejected");
          check(
            thrown.length === 0,
            `a racing priorStamp writer threw: ${String((thrown[0] as PromiseRejectedResult | undefined)?.reason)}`,
          );
          const landed = results.filter((r) => r.status === "fulfilled" && r.value.landed).length;
          check(landed === 1, `${landed} of two racing priorStamp writers landed, not 1`);
          check((await stored(tx.sql, key)).length === n, "the race left a set of the wrong size");
        },
      },
    );
  }
  /** A stored row of a census fixture, current unless `over` says otherwise. */
  const fixtureRow = (over: RawRow, index = 0): RawRow => ({
    index,
    model: slice.model,
    chunking: currentChunking,
    parts: 1,
    ...over,
  });

  /** The rows that make a key stale for `reason`, and the reasons the census counts it under. */
  function staleRows(
    reason: StaleReason,
    hash: string,
  ): { rows: RawRow[]; reasons: StaleReason[] } {
    const row = fixtureRow;
    switch (reason) {
      case "hashDrift":
        return { rows: [row({ hash: `${hash}-stale` })], reasons: [reason] };
      case "modelDrift":
        return { rows: [row({ hash, model: `${slice.model}-other` })], reasons: [reason] };
      case "chunkingDrift": {
        const old = { hash, chunking: `${slice.chunking as string}-old` };
        const rows =
          t.chunkingScope === "multiRow"
            ? [row({ ...old, parts: 2 }, 0), row({ ...old, parts: 2 }, 1)]
            : [row(old)];
        return { rows, reasons: [reason] };
      }
      case "incomplete": {
        const rows =
          set !== null && set.parts !== null
            ? [row({ hash, parts: 2 })]
            : [row({ hash }, 0), row({ hash }, 2)];
        return { rows, reasons: [reason] };
      }
      case "unstamped":
        // NULL is distinct from any expected hash.
        return {
          rows: [row({ hash: null })],
          reasons: predicate.reasons.hashDrift === undefined ? [reason] : [reason, "hashDrift"],
        };
      case "missing":
        return { rows: [], reasons: [reason] };
    }
  }

  /** Refuses unless the stalePredicate SELECT returns exactly the `stale` keys among `where`. */
  async function checkPredicateKeys(sql: Sql, where: string, stale: string[]): Promise<void> {
    const select = sourceKey(t).map((e, i) => `(${e})::text AS "k${i}"`);
    const found = await sql.unsafe<Record<string, string>>(
      `SELECT ${select.join(", ")} FROM ${t.source.from} ${predicate.join} WHERE (${t.source.live}) AND ${where} AND ${predicate.where}`,
    );
    const got = found.map((r) => t.key.map((_, i) => r[`k${i}`]).join("|")).sort();
    check(
      JSON.stringify(got) === JSON.stringify(stale),
      `the stalePredicate SELECT returned ${got.length} key(s), expected exactly the ${stale.length} stale one(s)`,
    );
  }

  cases.push(
    {
      name: "census-matches-candidates",
      async run(tx) {
        const seeded: { key: Scalar[]; reasons: StaleReason[] }[] = [];
        for (const reason of fixture.reasons) {
          const { key, hash } = await fixture.seed(tx.sql);
          const { rows, reasons } = staleRows(reason, hash);
          if (rows.length > 0) await fixture.seedRaw(tx.sql, key, rows);
          seeded.push({ key, reasons });
        }
        const current = await fixture.seed(tx.sql);
        await fixture.seedRaw(tx.sql, current.key, [fixtureRow({ hash: current.hash })]);
        const keys = [...seeded.map((s) => s.key), current.key];
        const where = keysWhere(t, keys);

        const c = await census(tx, slice, name, { where });
        const want: Partial<Record<StaleReason, number>> = {};
        for (const r of Object.keys(predicate.reasons) as StaleReason[]) want[r] = 0;
        for (const s of seeded) for (const r of s.reasons) want[r] = (want[r] ?? 0) + 1;
        check(
          JSON.stringify(c.reasons) === JSON.stringify(want),
          `census reasons ${JSON.stringify(c.reasons)}, expected ${JSON.stringify(want)}`,
        );
        check(
          c.qualifying === keys.length,
          `census qualifying ${c.qualifying}, expected ${keys.length}`,
        );
        check(
          c.candidates === seeded.length,
          `census candidates ${c.candidates}, expected ${seeded.length}`,
        );
        await checkPredicateKeys(tx.sql, where, seeded.map((s) => keyText(s.key)).sort());
      },
    },
    {
      name: "column-guard",
      async run(tx) {
        await assertVectorColumn(tx.sql, slice, name);
        let code: string | undefined;
        try {
          await checkVectorColumn(tx.sql, t, dims === 16_000 ? dims - 1 : dims + 1);
        } catch (err) {
          code = embedErrorCode(err);
        }
        check(
          code === "ERR_ROOTSTOCK_EMBED_COLUMN",
          "the column guard passed a slice of other dims",
        );
      },
    },
  );
  return cases;
}
