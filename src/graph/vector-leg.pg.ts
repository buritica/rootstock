// The vector leg against a real database, on every transactor kind: nearest
// first from the embeddings table, then the chunk, archive and kind filters,
// and an HNSW index that actually serves the scan.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Sql } from "../db/index.ts";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import { defineVocabulary, graphSchemaSql, graphSpec, vectorLeg } from "./index.ts";

const db = openTestTransactor();
const sc = `vec_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const spec = graphSpec({
  schema: sc,
  vocabulary: defineVocabulary({ kinds: [], surfaces: ["notes"] }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
});
const T = (t: string) => `"${sc}".${t}`;
const q = <R>(text: string, params: readonly (string | boolean)[] = []) =>
  db.transactor.sql.unsafe<R>(text, [...params]) as Promise<R[]>;
const MODEL = "test-model";
const QUERY = [1, 0, 0, 0];
const embedder = { model: MODEL, dims: 4, embed: async () => [QUERY] };

/** One entity with one chunk whose vector sits at `angle` radians from the query. */
async function doc(
  slug: string,
  angle: number,
  o: { kind?: string; archived?: boolean; stale?: boolean; model?: string } = {},
) {
  const [row] = await q<{ id: string }>(
    `INSERT INTO ${T("entities")} (slug, kind, name, actor, archived_at)
     VALUES ($1, $2, $1, 'test', CASE WHEN $3::boolean THEN now() END) RETURNING id::text AS id`,
    [slug, o.kind ?? "artifact", !!o.archived],
  );
  const id = row?.id as string;
  await q(
    `INSERT INTO ${T("chunks")} (entity_id, idx, chunking, text, char_start, char_end, chunk_hash, doc_hash)
     VALUES ($1::uuid, 0, 'test', $2, 0, 1, 'h1', 'h1')`,
    [id, `text of ${slug}`],
  );
  const v = `[${Math.cos(angle)},${Math.sin(angle)},0,0]`;
  await q(
    `INSERT INTO ${T("chunk_embeddings")} (entity_id, idx, model, dims, embedding, embedded_hash)
     VALUES ($1::uuid, 0, $2, 4, $3::halfvec, $4)`,
    [id, o.model ?? MODEL, v, o.stale ? "old" : "h1"],
  );
}

beforeAll(async () => {
  await q("CREATE EXTENSION IF NOT EXISTS vector");
  await db.transactor.sql.unsafe(graphSchemaSql(spec));
  await doc("near", 0.1);
  await doc("archived", 0.15, { archived: true });
  await doc("stale", 0.2, { stale: true });
  await doc("other-model", 0.05, { model: "other" });
  await doc("event", 0.25, { kind: "event" });
  await doc("mid", 0.5);
  await doc("far", 1.2);
});

afterAll(async () => {
  await db.transactor.sql.unsafe(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`);
  await db.close();
});

const run = async (take: number, kinds?: readonly string[], candidates?: (t: number) => number) => {
  const leg = vectorLeg(spec, embedder, undefined, candidates ? { candidates } : undefined);
  const out = await leg.run(
    { db: db.transactor.sql, query: "q", ...(kinds ? { kinds } : {}) },
    take,
  );
  return out?.rows.map((h) => h.slug) ?? [];
};

describe("vectorLeg", () => {
  test("nearest first; archived, stale, other-model rows are dropped", async () => {
    expect(await run(10)).toEqual(["near", "event", "mid", "far"]);
  });

  test("the run's kinds filter after the nearest cut", async () => {
    expect(await run(10, ["event"])).toEqual(["event"]);
  });

  test("filters run after the cut: a tight candidate count can leave the list short", async () => {
    // The 2 nearest of this model are near and archived; archived drops.
    expect(await run(2, undefined, (t) => t)).toEqual(["near"]);
    expect(await run(2)).toEqual(["near", "event"]);
  });

  test("scores are cosine similarity, highest first", async () => {
    const leg = vectorLeg(spec, embedder);
    const out = await leg.run({ db: db.transactor.sql, query: "q" }, 2);
    const scores = out?.rows.map((h) => h.score) ?? [];
    expect(scores[0]).toBeCloseTo(Math.cos(0.1), 2);
    expect(scores[0]).toBeGreaterThan(scores[1] as number);
  });

  test("with an HNSW index, the plan scans the index", async () => {
    await q(
      `CREATE INDEX IF NOT EXISTS ce_hnsw ON ${T("chunk_embeddings")} USING hnsw (embedding halfvec_cosine_ops)`,
    );
    await q(`ANALYZE ${T("chunk_embeddings")}`);
    const seen: string[] = [];
    const spy = {
      unsafe: async (...[text, params]: Parameters<Sql["unsafe"]>) => {
        seen.push(text);
        return db.transactor.sql.unsafe(text, params);
      },
    };
    const leg = vectorLeg(spec, embedder);
    await leg.run({ db: spy as never, query: "q" }, 3);
    const [statement] = seen;
    // A generic plan: what the planner does with the vector and model still
    // bound. enable_seqscan off picks the index whenever the shape allows it,
    // which is what this checks (the old join-first shape never did).
    await q("SET enable_seqscan = off");
    try {
      const plan = await q<{ "QUERY PLAN": string }>(`EXPLAIN (GENERIC_PLAN) ${statement}`);
      expect(plan.map((r) => r["QUERY PLAN"]).join("\n")).toContain("ce_hnsw");
    } finally {
      await q("RESET enable_seqscan");
    }
  });
});
