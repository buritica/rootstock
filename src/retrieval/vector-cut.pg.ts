// vectorCutLeg against a real HNSW index, on every transactor kind: the scan
// stops at hnsw.ef_search whatever the LIMIT, the settings lift it inside the
// leg's transaction only, and iterative scan keeps a filtered list full.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import { sql, trusted, vectorCutLeg, vectorRanked, withFallback } from "./index.ts";
import type { VectorSettings } from "./vector-cut.ts";

const db = openTestTransactor();
const s = `vcut_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const docs = trusted(`"${s}".docs`);
const N = 300;

beforeAll(async () => {
  const q = db.transactor.sql;
  await q.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
  await q.unsafe(`CREATE SCHEMA "${s}"`);
  await q.unsafe(
    `CREATE TABLE "${s}".docs (id int PRIMARY KEY, tag text NOT NULL, emb halfvec(3) NOT NULL)`,
  );
  // Points on a spiral, so distances to the query are distinct; one in ten tagged "rare".
  await q.unsafe(
    `INSERT INTO "${s}".docs
     SELECT g, CASE WHEN g % 10 = 0 THEN 'rare' ELSE 'common' END,
            ('[' || cos(g * 0.05) || ',' || sin(g * 0.05) || ',' || (g::float8 / ${N}) || ']')::halfvec
       FROM generate_series(1, ${N}) g`,
  );
  await q.unsafe(`CREATE INDEX ON "${s}".docs USING hnsw (emb halfvec_cosine_ops)`);
  await q.unsafe(`ANALYZE "${s}".docs`);
});

afterAll(async () => {
  await db.transactor.sql.unsafe(`DROP SCHEMA "${s}" CASCADE`);
  await db.close();
});

type Ctx = { settings?: VectorSettings; tag?: string };
type Row = { id: number; distance: number };

/** The statement and settings both legs below share; only where they run differs. */
const shared = {
  vector: () => [1, 0, 0],
  statement: (ctx: Ctx, take: number, vector: readonly number[] | string) =>
    vectorRanked({
      select: sql`d.id`,
      from: sql`${docs} d`,
      column: sql`d.emb`,
      vector,
      cast: "halfvec",
      ...(ctx.tag ? { where: sql`d.tag = ${ctx.tag}` } : {}),
      score: "distance",
      limit: take,
    }),
  settings: (ctx: Ctx) => ctx.settings,
};

const leg = vectorCutLeg<Ctx, Row>({
  ...shared,
  db: () => db.transactor.sql,
  transaction: () => (fn) => db.transactor.begin((tx) => fn(tx)),
});

// The planner must take the index on a table this small; the test is about the scan, not the plan.
// No tiebreak: an index orders by distance alone, so a second sort key hides it.
const run = (ctx: Ctx, take: number) =>
  db.transactor.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL enable_seqscan = off`);
    return vectorCutLeg<Ctx, Row>({
      ...shared,
      db: () => tx,
      transaction: () => (fn) => tx.savepoint((sp) => fn(sp)),
    }).run(ctx, take);
  });

describe("vectorCutLeg on HNSW", () => {
  test("an index scan stops at ef_search (40) whatever the limit", async () => {
    const answer = await run({}, 80);
    expect(answer?.side).toEqual({ asked: 80, returned: 40, settings: null });
  });

  // Every test client is max: 1, so each read below is on the connection the leg used.
  const efSearchNow = () =>
    db.transactor.begin(async (tx) => {
      const r = await tx.unsafe<{ v: string }>(`SELECT current_setting('hnsw.ef_search') AS v`);
      return r[0]?.v;
    });

  test("efSearch on a leg with its own transaction ends with that transaction", async () => {
    const answer = await leg.run({ settings: { efSearch: 100 } }, 80);
    expect(answer?.rows).toHaveLength(80);
    expect(answer?.side.settings).toEqual({ efSearch: 100 });
    expect(await efSearchNow()).toBe("40");
  });

  test("efSearch in a savepoint lifts the scan and lasts until the outer transaction ends", async () => {
    const inside = await db.transactor.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL enable_seqscan = off`);
      const answer = await vectorCutLeg<Ctx, Row>({
        ...shared,
        db: () => tx,
        transaction: () => (fn) => tx.savepoint((sp) => fn(sp)),
      }).run({ settings: { efSearch: 100 } }, 80);
      const r = await tx.unsafe<{ v: string }>(`SELECT current_setting('hnsw.ef_search') AS v`);
      return { returned: answer?.side.returned, after: r[0]?.v };
    });
    expect(inside).toEqual({ returned: 80, after: "100" });
    expect(await efSearchNow()).toBe("40");
  });

  test("a filter on the scan's rows comes back short; strict iterative scan fills it, nearest first", async () => {
    const short = await run({ tag: "rare" }, 20);
    expect(short?.rows.length).toBeLessThan(20);
    const full = await run({ tag: "rare", settings: { iterative: "strict_order" } }, 20);
    expect(full?.rows).toHaveLength(20);
    const d = (full?.rows ?? []).map((r) => Number(r.distance));
    expect(d).toEqual([...d].sort((a, b) => a - b));
  });

  test("withFallback: an exact leg answers when the fast one comes back short", async () => {
    // The fast leg takes the index (seqscan off), so ef_search cuts the filtered list short.
    const answer = await db.transactor.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL enable_seqscan = off`);
      const exact = vectorCutLeg<Ctx, Row>({
        vector: () => [1, 0, 0],
        statement: (_c, take, v) =>
          sql`SELECT * FROM (${vectorRanked({
            select: sql`d.id`,
            from: sql`${docs} d`,
            column: sql`d.emb`,
            vector: v,
            cast: "halfvec",
            where: sql`d.tag = 'rare'`,
            score: "distance",
            tiebreak: sql`d.id`,
            limit: N,
          })}) x ORDER BY distance, id LIMIT ${take}`,
        // No index for the exact leg: seqscan back on, index scans off, for the rest of the outer transaction.
        db: () => ({
          async unsafe<T>(query: string, params?: readonly unknown[]) {
            await tx.unsafe(`SET LOCAL enable_seqscan = on`);
            await tx.unsafe(`SET LOCAL enable_indexscan = off`);
            return tx.unsafe<T>(query, params);
          },
        }),
      });
      const fast = vectorCutLeg<Ctx, Row>({ ...shared, db: () => tx });
      return withFallback(fast, {
        fallback: exact,
        when: (_c, a, take) => a.side.returned < take,
      }).run({ tag: "rare" }, 20);
    });
    expect(answer?.side.fellBack).toBe(true);
    expect(answer?.side.inner.returned).toBeLessThan(20);
    expect(answer?.rows).toHaveLength(20);
  });
});
