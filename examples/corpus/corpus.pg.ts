// examples/corpus end to end, on every transactor kind: a multilingual
// corpus of timed documents ingested through runPull, chunked on its
// segments, stemmed per chunk language, embedded through an
// OpenAI-compatible endpoint, searched with anchors and deep links, re-cut
// on a chunker bump, and measured with the eval kit. Tests run in order.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openTestTransactor } from "../../src/db/transactor.pg-support.ts";
import { hitsToRanked, parseQuestionSet, runRecall } from "../../src/eval/index.ts";
import {
  embedChunks,
  paragraphChunker,
  recutChunks,
  segmentChunker,
  writeChunks,
} from "../../src/graph/index.ts";
import { hashEmbedder } from "../../src/graph/testing.ts";
import { openAiEmbedder } from "../../src/llm/index.ts";
import {
  lockDriver,
  openBunSqlClient,
  openPostgresJsClient,
} from "../../src/lock/fixtures.pg-support.ts";
import { bunSqlLockSession, postgresJsLockSession } from "../../src/lock/index.ts";
import {
  applyMigrations,
  filenameTracker,
  migrateSlice,
  rootstockSource,
  sqlFolderFrom,
} from "../../src/migrate/index.ts";
import { searchTool } from "../../src/tools/index.ts";
import { config, DIMS, MIGRATION, migrationText, packDeps, segmentsOf, syncTalks } from "./app.ts";
import { TALKS } from "./corpus.ts";
import QUESTIONS from "./questions.json";

const db = openTestTransactor();
const tx = db.transactor;
const sc = `corpus_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const c = config(sc);
const T = (t: string) => `"${sc}".${t}`;
const openLock = () =>
  lockDriver() === "bun-sql"
    ? bunSqlLockSession(openBunSqlClient(), c.lock)
    : postgresJsLockSession(openPostgresJsClient(), c.lock);

// A local OpenAI-compatible embeddings server, as llama-server would answer.
const model = hashEmbedder(DIMS);
let requests = 0;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname !== "/v1/embeddings") return new Response("no", { status: 404 });
    const body = (await req.json()) as { model: string; input: string[] };
    requests++;
    const vectors = await model.embed(body.input);
    return Response.json({
      object: "list",
      model: body.model,
      data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
    });
  },
});
const embedder = openAiEmbedder({
  baseUrl: `http://127.0.0.1:${server.port}/v1`,
  model: "local-embed",
  dims: DIMS,
  maxBatch: 8,
});
const deps = () => packDeps(tx, c, embedder);

beforeAll(async () => {
  await tx.sql.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
});

afterAll(async () => {
  server.stop(true);
  await tx.sql.unsafe(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`);
  await db.close();
});

describe("a timed multilingual corpus", () => {
  test("the template with chunk anchors and language applies through migrate", async () => {
    const enc = new TextEncoder();
    const slice = migrateSlice({ schema: sc });
    const result = await applyMigrations(
      tx,
      slice,
      [
        rootstockSource(slice),
        {
          name: "graph",
          tracker: filenameTracker({ schema: sc, table: "graph_migrations" }),
          migrations: sqlFolderFrom([MIGRATION], () => enc.encode(migrationText(sc)), {
            name: "graph",
          }),
        },
      ],
      {
        entry: "deploy",
        backup: { skip: "throwaway test database" },
        fix: "bun src/migrate.ts apply --manual",
      },
    );
    expect(result.applied.map((a) => a.id)).toContain(MIGRATION);
  });

  test("ingest chunks on segment boundaries, each chunk with its anchor and language", async () => {
    const report = await syncTalks(tx, c, openLock);
    expect(report).toMatchObject({ status: "ok", listed: 6, written: 6, quarantined: 0 });
    const rows = await tx.sql.unsafe<{
      slug: string;
      text: string;
      lang: string | null;
      anchor_start: number;
      anchor_end: number;
    }>(
      `SELECT e.slug, c.text, c.lang, c.anchor_start, c.anchor_end
         FROM ${T("chunks")} c JOIN ${T("entities")} e ON e.id = c.entity_id
        ORDER BY e.slug, c.idx`,
    );
    const rain = rows.filter((r) => r.slug === "garden-hour-rain01");
    // 400 characters a chunk: two paragraphs, then two.
    expect(rain.map((r) => [Number(r.anchor_start), Number(r.anchor_end)])).toEqual([
      [0, 131],
      [131, 300],
    ]);
    expect(rain[0]?.text.startsWith("Welcome back.")).toBe(true);
    expect(new Set(rows.map((r) => r.lang))).toEqual(new Set(["en", "es", "pt", null]));
    // A segment in another language starts its own chunk, stored in that language.
    const abono = rows.filter((r) => r.slug === "huerta-viva-abono03");
    expect(abono.at(-1)?.lang).toBe("pt");
    expect(abono.at(-1)?.text.startsWith("Nossa convidada")).toBe(true);
    expect(abono.slice(0, -1).every((r) => r.lang === "es")).toBe(true);
    // A code the graph does not declare ("und") stores no language, so every
    // language's stemmer reads the chunk.
    const bye = rows.find((r) => r.text === "Tchau, tchau!");
    expect(bye?.lang).toBeNull();
    // Each chunk is stemmed in its own language only.
    const [stems] = await tx.sql.unsafe<{ es_in_en: number; es_in_es: number }>(
      `SELECT count(*) FILTER (WHERE tsv_en IS NOT NULL)::int AS es_in_en,
              count(*) FILTER (WHERE tsv_es IS NOT NULL)::int AS es_in_es
         FROM ${T("chunks")} WHERE lang = 'es'`,
    );
    expect(stems?.es_in_en).toBe(0);
    expect(stems?.es_in_es).toBeGreaterThan(0);
    const [und] = await tx.sql.unsafe<{ all: boolean }>(
      `SELECT (tsv_en IS NOT NULL AND tsv_es IS NOT NULL AND tsv_pt IS NOT NULL) AS all
         FROM ${T("chunks")} WHERE text = 'Tchau, tchau!'`,
    );
    expect(und?.all).toBe(true);
  });

  test("a second sync writes nothing", async () => {
    const report = await syncTalks(tx, c, openLock);
    expect(report).toMatchObject({ listed: 6, written: 0, unchanged: 6 });
  });

  test("chunks embed through the OpenAI-compatible endpoint", async () => {
    const r = await embedChunks(tx.sql, c.spec, embedder, { limit: 1_000 });
    expect(r.written).toBe(r.candidates);
    expect(r.written).toBeGreaterThan(6);
    expect(requests).toBeGreaterThan(1);
  });

  test("search stems a Spanish query in Spanish and answers the passage's anchor and link", async () => {
    const r = await searchTool(deps(), { query: "cosecha de miel con jeringa" });
    const top = r.fused[0];
    expect(top?.slug).toBe("huerta-viva-abejas04");
    expect(top?.passage?.anchor).toEqual({ start: 170, end: 260 });
    expect(top?.passage?.link).toBe("https://video.example/watch?v=abejas04&t=170s");
    expect(r.untrusted.fields).toContain("fused[].passage.link");
    // "abejas" matches "abeja" only through the Spanish stemmer.
    const stemmed = await searchTool(deps(), { query: "abeja", limit: 5 });
    expect(stemmed.legs.passages?.map((h) => h.slug)).toContain("huerta-viva-abejas04");
  });

  test("the app's filters narrow every leg", async () => {
    const r = await searchTool(deps(), { query: "solo palha", filters: { lang: "es" } });
    expect(r.fused.every((h) => h.slug.startsWith("huerta-viva"))).toBe(true);
    const tierA = await searchTool(deps(), { query: "", filters: { tier: "A" } });
    expect(tierA.fused.map((h) => h.slug).sort()).toEqual([
      "garden-hour-rain01",
      "huerta-viva-abono03",
      "terra-boa-solo05",
    ]);
  });

  test("tier-1 recall over the pack's search: every answerable question in the top 3", async () => {
    const set = parseQuestionSet(QUESTIONS);
    const report = await runRecall(
      set,
      async (q) => hitsToRanked((await searchTool(deps(), { query: q.question, limit: 10 })).fused),
      // One search at a time: on Bun 1.3.14, concurrent queries on one Bun.SQL
      // client can stall (1.4 is fine), and this test runs on both.
      { ks: [1, 3, 10], concurrency: 1 },
    );
    expect(report.unanswerable).toEqual(["q07"]);
    expect(report.errors).toBe(0);
    expect(report.hitAt["3"]).toBe(1);
    expect(Object.keys(report.byLang).sort()).toEqual(["en", "es", "pt"]);
  });

  test("a chunker bump re-cuts every set; only moved text re-embeds", async () => {
    const finer = segmentChunker({ maxChars: 200, maxSpan: 180 });
    // Segments are not stored: the default refuses a set that was cut with them.
    await expect(recutChunks(tx, c.spec, finer, { limit: 100 })).rejects.toThrow(/give input/);
    // Skipped entities stay stale; `after` goes on past them.
    const skip = { limit: 4, input: async () => null };
    const first = await recutChunks(tx, c.spec, finer, skip);
    expect(first).toMatchObject({ candidates: 4, rewritten: 0, skipped: 4 });
    const rest = await recutChunks(tx, c.spec, finer, { ...skip, after: first.last as string });
    expect(rest.candidates).toBe(2);
    const bySlug = new Map(TALKS.map((t) => [t.id.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), t]));
    const r = await recutChunks(tx, c.spec, finer, {
      limit: 100,
      input: async (e) => {
        const t = bySlug.get(e.slug);
        return t ? { body: t.text, segments: segmentsOf(t), lang: t.language } : null;
      },
    });
    expect(r).toMatchObject({ candidates: 6, rewritten: 6, skipped: 0 });
    expect((await recutChunks(tx, c.spec, finer, { limit: 100 })).candidates).toBe(0);
    const [n] = await tx.sql.unsafe<{ chunks: number; stale: number }>(
      `SELECT count(*)::int AS chunks,
              count(*) FILTER (WHERE v.embedded_hash IS DISTINCT FROM c.chunk_hash)::int AS stale
         FROM ${T("chunks")} c LEFT JOIN ${T("chunk_embeddings")} v USING (entity_id, idx)`,
    );
    const again = await embedChunks(tx.sql, c.spec, embedder, { limit: 1_000 });
    expect(again.candidates).toBe(n?.stale as number);
    expect(again.candidates).toBeGreaterThan(0);
    // Chunks whose text did not move kept their vectors.
    expect(again.candidates).toBeLessThan(n?.chunks as number);
  });

  test("without input, a re-cut takes the stored body only when the set was cut from it", async () => {
    const [e] = await tx.sql.unsafe<{ id: string; body: string }>(
      `SELECT id, body FROM ${T("entities")} ORDER BY id LIMIT 1`,
    );
    const { id, body } = e as { id: string; body: string };
    const chunksOf = () =>
      tx.sql.unsafe(`SELECT text FROM ${T("chunks")} WHERE entity_id = $1 ORDER BY idx`, [id]);
    const one = { limit: 1 };
    const old = paragraphChunker(150);
    await tx.begin((t) => writeChunks(t, c.spec, id, "Another text.", old, { lang: "en" }));
    await expect(recutChunks(tx, c.spec, paragraphChunker(160), one)).rejects.toThrow(/give input/);
    expect(await chunksOf()).toHaveLength(1);
    await tx.begin((t) => writeChunks(t, c.spec, id, body, old, { lang: "en" }));
    const r = await recutChunks(tx, c.spec, paragraphChunker(160), one);
    expect(r).toEqual({ candidates: 1, rewritten: 1, skipped: 0, last: id });
  });
});
