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

const leg = vectorCutLeg<Ctx, Row>({
  vector: () => [1, 0, 0],
  statement: (ctx, take, vector) =>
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
  settings: (ctx) => ctx.settings,
  db: () => db.transactor.sql,
  transaction: () => (fn) => db.transactor.begin((tx) => fn(tx)),
});

// The planner must take the index on a table this small; the test is about the scan, not the plan.
// No tiebreak: an index orders by distance alone, so a second sort key hides it.
const run = (ctx: Ctx, take: number) =>
  db.transactor.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL enable_seqscan = off`);
    return vectorCutLeg<Ctx, Row>({
      vector: () => [1, 0, 0],
      statement: (c, t, v) =>
        vectorRanked({
          select: sql`d.id`,
          from: sql`${docs} d`,
          column: sql`d.emb`,
          vector: v,
          cast: "halfvec",
          ...(c.tag ? { where: sql`d.tag = ${c.tag}` } : {}),
          score: "distance",
          limit: t,
        }),
      settings: (c) => c.settings,
      db: () => tx,
      transaction: () => (fn) => tx.savepoint((sp) => fn(sp)),
    }).run(ctx, take);
  });

describe("vectorCutLeg on HNSW", () => {
  test("an index scan stops at ef_search (40) whatever the limit", async () => {
    const answer = await run({}, 80);
    expect(answer?.side).toEqual({ asked: 80, returned: 40, settings: null });
  });

  test("efSearch lifts it for this statement only", async () => {
    const answer = await run({ settings: { efSearch: 100 } }, 80);
    expect(answer?.rows).toHaveLength(80);
    expect(answer?.side.settings).toEqual({ efSearch: 100 });
    const after = await db.transactor.sql.unsafe<{ v: string }>(
      `SELECT current_setting('hnsw.ef_search') AS v`,
    );
    expect(after[0]?.v).toBe("40");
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
      db: () => db.transactor.sql,
    });
    const answer = await withFallback(leg, {
      fallback: exact,
      when: (_ctx, a, take) => a.rows.length < take,
    }).run({ tag: "rare" }, 20);
    expect(answer?.rows).toHaveLength(20);
  });
});
