// The pooling leg against a real database, on every transactor kind:
// pooledLinks over an app's own tables, and graphPoolLeg over the target's.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import {
  ident,
  type PooledLinksInput,
  type PoolLink,
  pooledLinks,
  runLegs,
  sql,
} from "../retrieval/index.ts";
import {
  defineVocabulary,
  type GraphPoolLegOptions,
  graphPoolLeg,
  graphSchemaSql,
  graphSpec,
} from "./index.ts";

const db = openTestTransactor();
const sc = `pool_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const spec = graphSpec({
  schema: sc,
  vocabulary: defineVocabulary({ kinds: [], surfaces: ["notes"] }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
});
const T = (t: string) => `"${sc}".${t}`;
const q = <R>(text: string, params: readonly unknown[] = []) =>
  db.transactor.sql.unsafe<R>(text, [...params]) as Promise<R[]>;

const idOf = new Map<string, string>();
async function entity(
  slug: string,
  o: { kind?: string; chunks?: string[]; archived?: boolean } = {},
) {
  const [row] = await q<{ id: string }>(
    `INSERT INTO ${T("entities")} (slug, kind, name, actor, archived_at)
     VALUES ($1, $2, $3, 'test', CASE WHEN $4::boolean THEN now() END) RETURNING id::text AS id`,
    [slug, o.kind ?? "artifact", slug.replaceAll("-", " "), !!o.archived],
  );
  const id = row?.id as string;
  idOf.set(slug, id);
  for (const [idx, text] of (o.chunks ?? []).entries())
    await q(
      `INSERT INTO ${T("chunks")} (entity_id, idx, chunking, text, char_start, char_end, chunk_hash, doc_hash)
       VALUES ($1::uuid, $2::int, 'test', $3, 0, 1, 'h', 'h')`,
      [id, idx, text],
    );
}
/** `day` orders the edges: a later day is a newer edge. */
async function edge(from: string, to: string, relType: string, day: number, archived = false) {
  await q(
    `INSERT INTO ${T("relationships")} (source_id, target_id, rel_type, actor, created_at, archived_at)
     VALUES ($1::uuid, $2::uuid, $3, 'test', timestamptz '2026-01-01' + make_interval(days => $4::int),
             CASE WHEN $5::boolean THEN now() END)`,
    [idOf.get(from), idOf.get(to), relType, day, archived],
  );
}

beforeAll(async () => {
  await q("CREATE EXTENSION IF NOT EXISTS vector");
  await db.transactor.sql.unsafe(graphSchemaSql(spec));
  await q(`CREATE TABLE ${T("mentions")} (page_id bigint, doc_id text, seen int, hidden boolean)`);
  await q(`CREATE TABLE ${T("tags")} (tag_page bigint, tagged text, weight int)`);
  await q(`INSERT INTO ${T("mentions")} VALUES
    (1, 'a', 1, false), (1, 'b', 2, false), (1, 'c', 3, false), (1, 'secret', 9, true),
    (1, NULL, 8, false), (2, 'd', 1, false), (3, 'e', 1, false)`);
  await q(`INSERT INTO ${T("tags")} VALUES (1, 'x', 5), (1, 'y', 6)`);

  await entity("wren-hollis", { kind: "person" });
  await entity("wren-archive", { kind: "person", archived: true });
  await entity("kiln-project", { kind: "project" });
  await entity("glaze-log", {
    chunks: [
      "Nothing here.",
      "Glaze cracked; glaze recipe changed to a slower glaze.",
      "The glaze shelf.",
    ],
  });
  await entity("firing-plan", { chunks: ["The glaze firing starts on Monday."] });
  await entity("old-minutes", { chunks: ["Minutes about the roof."] });
  await entity("new-minutes", { chunks: ["Minutes about the door."] });
  await entity("gone-note", { chunks: ["glaze glaze glaze"], archived: true });
  await entity("cut-note", { chunks: ["glaze glaze glaze"] });
  await entity("stranger-note", { chunks: ["glaze glaze glaze"] });
  await entity("kiln-opening", { kind: "event", chunks: ["Opening day."] });

  await edge("glaze-log", "wren-hollis", "ABOUT", 1);
  await edge("glaze-log", "wren-hollis", "PARTICIPANT", 9);
  await edge("firing-plan", "wren-hollis", "ABOUT", 2);
  await edge("old-minutes", "wren-hollis", "ABOUT", 3);
  await edge("new-minutes", "wren-hollis", "ABOUT", 4);
  await edge("gone-note", "wren-hollis", "ABOUT", 5);
  await edge("cut-note", "wren-hollis", "ABOUT", 6, true);
  await edge("stranger-note", "wren-archive", "ABOUT", 7);
  // The page is the source here, and one end is another page.
  await edge("wren-hollis", "kiln-opening", "RELATED_TO", 5);
  await edge("kiln-project", "wren-hollis", "ABOUT", 8);
});

afterAll(async () => {
  await db.transactor.sql.unsafe(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`);
  await db.close();
});

describe("pooledLinks", () => {
  const mentions = {
    table: sql`${ident(`${sc}.mentions`)} m`,
    pageColumn: sql`m.page_id`,
    docColumn: sql`m.doc_id`,
    where: sql`NOT m.hidden`,
    orderBy: sql`m.seen DESC`,
  };
  const tags = {
    table: ident(`${sc}.tags`),
    pageColumn: ident("tag_page"),
    docColumn: ident("tagged"),
    orderBy: sql`weight DESC`,
  };
  const run = async (o: Partial<PooledLinksInput>) => {
    const f = pooledLinks({
      links: [mentions],
      pageIds: ["1", "2"],
      perPage: 2,
      keyType: "bigint",
      ...o,
    });
    return (await q<PoolLink>(f.text, f.params)).map((r) => `${r.pageId}:${r.docId}`);
  };

  test("the cap is per page, in the table's order; filtered and null documents are left out", async () => {
    expect(await run({})).toEqual(["1:c", "1:b", "2:d"]);
    expect(await run({ perPage: 10 })).toEqual(["1:c", "1:b", "1:a", "2:d"]);
    expect(await run({ pageIds: [] })).toEqual([]);
  });

  test("a page id comes back as it was passed, whatever its column's text form", async () => {
    expect(await run({ pageIds: ["002"] })).toEqual(["002:d"]);
  });

  test("two tables take turns under one per-page cap", async () => {
    expect(await run({ links: [mentions, tags], perPage: 3 })).toEqual([
      "1:c",
      "1:y",
      "1:b",
      "2:d",
    ]);
  });

  test("a document linked by two tables spends one place under the cap", async () => {
    // Both answer c, b, a: counted twice, c and b would leave a no room.
    expect(await run({ links: [mentions, mentions], perPage: 3 })).toEqual([
      "1:c",
      "1:b",
      "1:a",
      "2:d",
    ]);
  });
});

describe("graphPoolLeg", () => {
  const options: GraphPoolLegOptions = {
    pageKinds: ["person", "project"],
    links: [
      { relType: "ABOUT", pageIs: "target" },
      { relType: "PARTICIPANT", pageIs: "target" },
      { relType: "RELATED_TO", pageIs: "source" },
    ],
  };
  const run = async (
    query: string,
    o: Partial<GraphPoolLegOptions> = {},
    run: { limit?: number; kinds?: string[] } = {},
  ) => {
    const ctx = { db: db.transactor.sql, query, ...(run.kinds ? { kinds: run.kinds } : {}) };
    const legs = await runLegs(
      ctx,
      { pool: graphPoolLeg(spec, { ...options, ...o }) },
      { limit: run.limit ?? 20 },
    );
    if (!legs.pool) throw new Error("the leg did not run");
    return { ...legs.pool, slugs: legs.pool.items.map((h) => h.slug) };
  };

  test("matching documents by best passage, then the rest newest edge first, both directions", async () => {
    const r = await run("wren hollis glaze");
    expect(r.slugs).toEqual([
      "glaze-log",
      "firing-plan",
      "kiln-opening", // day 5, the page is the edge's source
      "new-minutes",
      "old-minutes",
    ]);
    expect(r.side).toEqual({ pages: 1, pooled: 5, matched: 2 });
    expect(r.truncated).toBe(false);
    // One row per document, its best chunk of the two that match.
    expect(r.items[0]?.passage?.idx).toBe(1);
    expect(r.items[0]?.score).toBeGreaterThan(0);
    expect(r.items[2]).toMatchObject({ kind: "event", score: 0 });
    expect(r.items[2]).not.toHaveProperty("passage");
    for (const h of r.items) expect(h.pooledFrom).toEqual([idOf.get("wren-hollis") as string]);
  });

  test("an archived page is never opened, though the query matches its name", async () => {
    const r = await run("wren");
    expect(r.side.pages).toBe(1);
    expect(r.slugs).not.toContain("stranger-note");
  });

  test("one direction only, when only one is asked for", async () => {
    const r = await run("wren hollis glaze", {
      links: [{ relType: "RELATED_TO", pageIs: "source" }],
    });
    expect(r.slugs).toEqual(["kiln-opening"]);
    const wrongWay = await run("wren hollis", {
      links: [{ relType: "RELATED_TO", pageIs: "target" }],
    });
    expect(wrongWay.slugs).toEqual([]);
  });

  test("the per-page cap keeps the newest links, and two edges to one document spend one place", async () => {
    // glaze-log (day 9 and day 1), then kiln-opening (day 5).
    const r = await run("wren hollis", { limits: { perPage: 2 } });
    expect([...r.slugs].sort()).toEqual(["glaze-log", "kiln-opening"]);
    const three = await run("wren hollis", { limits: { perPage: 3 } });
    expect([...three.slugs].sort()).toEqual(["glaze-log", "kiln-opening", "new-minutes"]);
  });

  test("the run's kinds filter documents before the cap, never the pages", async () => {
    const r = await run("wren hollis glaze", { limits: { perPage: 1 } }, { kinds: ["event"] });
    expect(r.slugs).toEqual(["kiln-opening"]);
  });

  test("the limit cuts and says so; a query that names no page answers an empty list", async () => {
    const r = await run("wren hollis glaze", {}, { limit: 2 });
    expect(r.slugs).toEqual(["glaze-log", "firing-plan"]);
    expect(r.truncated).toBe(true);
    const none = await run("zeppelin");
    expect(none.items).toEqual([]);
    expect(none.side).toEqual({ pages: 0, pooled: 0, matched: 0 });
  });
});
