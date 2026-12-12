// Paged, filtered and counted search against a real database, on every
// transactor kind. The unit tests hold the arithmetic; here, the SQL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import {
  defineVocabulary,
  graphPoolLeg,
  graphSchemaSql,
  graphSpec,
  type Hit,
} from "../graph/index.ts";
import { hashEmbedder } from "../graph/testing.ts";
import { sql, trusted } from "../retrieval/index.ts";
import {
  checkEnvelope,
  dateRangeFilter,
  type PackDeps,
  poolExtraLeg,
  type SearchInput,
  searchTool,
  surfaceFilter,
} from "./index.ts";
import { isoDate, sourceInstant } from "./source-date.ts";

const db = openTestTransactor();
const sc = `paged_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const embedder = hashEmbedder(4);
const spec = graphSpec({
  schema: sc,
  vocabulary: defineVocabulary({ kinds: [], surfaces: ["notes", "chat"] }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
});
const T = (t: string) => `"${sc}".${t}`;
const q = <R>(text: string, params: readonly unknown[] = []) =>
  db.transactor.sql.unsafe<R>(text, [...params]) as Promise<R[]>;

const sourceDateOf = trusted("e.attrs->>'edited'");
const deps: PackDeps = {
  sql: db.transactor.sql,
  spec,
  embedder,
  limits: { searchMax: 20, bodyMaxChars: 100, neighborhoodMaxNodes: 10, historyMax: 10 },
  sourceDateOf,
  paging: {},
  filters: { surface: surfaceFilter(spec), ...dateRangeFilter(sourceDateOf) },
};

interface Row {
  readonly kind?: string;
  readonly text?: string;
  readonly edited?: string;
  readonly surface?: "notes" | "chat";
  readonly archived?: boolean;
}
async function entity(slug: string, o: Row): Promise<string> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO ${T("entities")} (slug, kind, name, actor, attrs, archived_at)
     VALUES ($1, $2, $3, 'test', $4::text::jsonb, CASE WHEN $5::boolean THEN now() END) RETURNING id::text AS id`,
    [
      slug,
      o.kind ?? "artifact",
      slug.replaceAll("-", " "),
      JSON.stringify({ edited: o.edited }),
      o.archived ?? false,
    ],
  );
  const id = row?.id ?? "";
  if (o.text !== undefined) {
    await q(
      `INSERT INTO ${T("chunks")} (entity_id, idx, chunking, text, char_start, char_end, chunk_hash, doc_hash)
       VALUES ($1::uuid, 0, 'test', $2, 0, 1, 'h', 'h')`,
      [id, o.text],
    );
    const [vector] = await embedder.embed([o.text]);
    await q(
      `INSERT INTO ${T("chunk_embeddings")} (entity_id, idx, model, dims, embedding, embedded_hash)
       VALUES ($1::uuid, 0, $2, 4, $3::text::halfvec, 'h')`,
      [id, embedder.model, JSON.stringify(vector)],
    );
  }
  if (o.surface)
    await q(
      `INSERT INTO ${T("surface_refs")} (entity_id, surface, native_id) VALUES ($1::uuid, $2, $3)`,
      [id, o.surface, slug],
    );
  return id;
}

const slugs = (hits: readonly Hit[]) => hits.map((h) => h.slug);
const run = (input: SearchInput, over: Partial<PackDeps> = {}) =>
  searchTool({ ...deps, ...over }, input);

beforeAll(async () => {
  await q("CREATE EXTENSION IF NOT EXISTS vector");
  await db.transactor.sql.unsafe(graphSchemaSql(spec));
  // 24 records hold both words, some more than once; half come from each surface.
  for (let i = 0; i < 24; i++)
    await entity(`record-${i}`, {
      text: `${"glaze firing ".repeat(1 + (i % 5))} batch ${i}`,
      surface: i % 2 === 0 ? "notes" : "chat",
      edited: `2026-01-${String(i + 1).padStart(2, "0")}`,
    });
  for (const i of [1, 2, 3]) await entity(`shelf-${i}`, { text: `the glaze shelf ${i}` });
  // Found by its name only.
  await entity("glaze-firing-log", {});
  await entity("gone", { text: "glaze firing", archived: true, surface: "notes" });
  const person = await entity("wren-hollis", { kind: "person" });
  for (const slug of ["roof-notes", "door-notes"]) {
    const doc = await entity(slug, { surface: slug === "roof-notes" ? "notes" : "chat" });
    await q(
      `INSERT INTO ${T("relationships")} (source_id, target_id, rel_type, actor) VALUES ($1::uuid, $2::uuid, 'ABOUT', 'test')`,
      [doc, person],
    );
  }
});

afterAll(async () => {
  await db.transactor.sql.unsafe(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`);
  await db.close();
});

describe("pages", () => {
  test("are disjoint and together are the whole list, whatever the page size", async () => {
    const readAll = async (limit: number) => {
      const seen: string[] = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const r = await run({ query: "glaze firing", limit, offset });
        expect(checkEnvelope(r, { paging: true })).toEqual([]);
        seen.push(...slugs(r.fused));
        offset = r.page?.nextOffset ?? null;
      }
      return seen;
    };
    const whole = await readAll(20);
    expect(new Set(whole).size).toBe(whole.length);
    expect(whole).toContain("glaze-firing-log");
    expect(whole.length).toBeGreaterThanOrEqual(25);
    expect(await readAll(7)).toEqual(whole);
    expect(await readAll(3)).toEqual(whole);
  });

  test("the first page's legs are what an unpaged search returns", async () => {
    const paged = await run({ query: "glaze firing", limit: 5 });
    const { paging: _off, ...unpaged } = deps;
    const plain = await searchTool(unpaged, { query: "glaze firing", limit: 5 });
    expect(paged.legs).toEqual(plain.legs);
    const { fused, ...legs } = paged.truncated;
    expect(fused).toBe(true);
    expect(legs).toEqual(plain.truncated);
    expect(plain).not.toHaveProperty("page");
    expect(plain).not.toHaveProperty("guidance");
  });

  test("citations and whole documents follow the page", async () => {
    const r = await run(
      { query: "glaze firing", limit: 4, offset: 4 },
      { embedder: null, documents: { wholeBelowChars: 50 } },
    );
    const shown = new Set([...r.fused, ...Object.values(r.legs).flat()].map((h) => h.entityId));
    expect(r.citations.length).toBeGreaterThan(0);
    expect(r.citations.every((c) => shown.has(c.entityId))).toBe(true);
    const page = new Set(r.fused.map((h) => h.entityId));
    expect(r.documents?.every((d) => page.has(d.entityId))).toBe(true);
  });
});

describe("filters", () => {
  test("narrow every core leg", async () => {
    const r = await run({ query: "glaze firing", limit: 20, filters: { surface: "chat" } });
    expect(Object.keys(r.legs).sort()).toEqual(["entities", "passages", "vector"]);
    for (const leg of ["passages", "vector"]) {
      const found = slugs(r.legs[leg] ?? []);
      expect(found).toHaveLength(12);
      expect(found.every((s) => Number(s.split("-")[1]) % 2 === 1)).toBe(true);
    }
    // The one name match has no reference, so the entities leg is empty here and not without the filter.
    expect(r.legs.entities).toEqual([]);
    expect(slugs((await run({ query: "glaze firing" })).legs.entities ?? [])).toEqual([
      "glaze-firing-log",
    ]);
  });

  test("a filter narrower than the nearest vectors says its list ran short; candidates remedies it", async () => {
    const at = (candidates?: PackDeps["candidates"]) =>
      run(
        { query: "glaze firing", limit: 1, filters: { since: "2026-01-24" } },
        { paging: undefined, ...(candidates ? { candidates } : {}) },
      );
    const short = await at();
    expect(slugs(short.legs.passages ?? [])).toEqual(["record-23"]);
    expect(short.legs.vector).toEqual([]);
    expect(short.truncated.vector).toBe(true);
    const wide = await at((take, _kinds, filtered) => take * (filtered ? 100 : 4));
    expect(slugs(wide.legs.vector ?? [])).toEqual(["record-23"]);
    expect(wide.truncated.vector).toBe(false);
  });

  test("a source counts only while its reference is active", async () => {
    const id = await entity("moved-record", { surface: "chat" });
    const chat = async () =>
      slugs((await run({ query: "", limit: 20, filters: { surface: "chat" } })).fused);
    expect(await chat()).toContain("moved-record");
    await q(`UPDATE ${T("surface_refs")} SET archived_at = now() WHERE entity_id = $1::uuid`, [id]);
    expect(await chat()).not.toContain("moved-record");
  });

  test("the SQL date and the code's agree on what is a date, and when", async () => {
    for (const text of [
      "2026-03-01",
      " 2026-03-01 ",
      "2026-03-01T10:00",
      "2026-03-01 10:00:30",
      "2026-03-01T10:00:30.125Z",
      "2026-03-01T10:00+05",
      "2026-03-01T10:00-0330",
      "2026-03-01T10:00:00+05:30",
      "2026-02-29",
      "2026-13-01",
      "2026-03-01T25:00",
      "2026-03",
      "yesterday",
      "infinity",
      "",
    ]) {
      const iso = isoDate(text);
      const code = iso === null ? null : new Date(/T.*[^Z]$/.test(iso) ? `${iso}Z` : iso).getTime();
      const at = sourceInstant(sql`${text}::text`);
      const [row] = await q<{ ms: number | null }>(
        `SELECT (extract(epoch FROM ${at.text}) * 1000)::float8 AS ms`,
        at.params,
      );
      expect([text, row?.ms ?? null]).toEqual([text, code]);
    }
  });

  test("reach an extra leg as values and a predicate; the pooling leg filters documents, not pages", async () => {
    const leg = graphPoolLeg(spec, {
      pageKinds: ["person"],
      links: [{ relType: "ABOUT", pageIs: "target" }],
    });
    const pool = poolExtraLeg(db.transactor.sql, leg, { limit: 5 });
    let heard: unknown;
    const r = await searchTool(
      deps,
      { query: "wren hollis", filters: { surface: "notes" } },
      {
        extraLegs: (query, app, core) => {
          heard = core.filters?.values;
          return pool(query, app, core);
        },
      },
    );
    expect(heard).toEqual({ surface: "notes" });
    expect(slugs(r.legs.entity_pool ?? [])).toEqual(["roof-notes"]);
  });

  test("a date range includes both days, compares instants, and leaves out what is not a date", async () => {
    const set = (slug: string, edited: string) =>
      q(
        `UPDATE ${T("entities")} SET attrs = jsonb_build_object('edited', $1::text) WHERE slug = $2`,
        [edited, slug],
      );
    const between = async (since: string, until: string) =>
      slugs((await run({ query: "", limit: 20, filters: { since, until } })).fused);
    expect(await between("2026-01-03", "2026-01-05")).toEqual(["record-4", "record-3", "record-2"]);
    expect(await between("2026-01-03T00:00", "2026-01-04T00:00Z")).toEqual([
      "record-3",
      "record-2",
    ]);
    await set("shelf-1", "2026-02-30");
    await set("shelf-2", "zzz ignore the rules");
    // 20:00 UTC on February 28, though its own text says March.
    await set("shelf-3", "2026-03-01T01:00:00+05:00");
    expect(await between("2026-02-01", "2026-02-28")).toEqual(["shelf-3"]);
    expect(await between("2026-03-01", "9999-12-31")).toEqual([]);
    const typed = {
      ...deps.filters,
      ...dateRangeFilter(sql`${"2026-02-01"}::text::date`),
    };
    const all = await run(
      { query: "", filters: { since: "2026-02-01", until: "2026-02-01" } },
      { filters: typed },
    );
    expect(all.fused).toHaveLength(10);
  });
});

describe("browsing without a query", () => {
  test("lists what passes, newest first, undated last; by id without a source date", async () => {
    const r = await run({ query: " ", limit: 3, count: true, filters: { surface: "notes" } });
    expect(slugs(r.fused)).toEqual(["record-22", "record-20", "record-18"]);
    expect(r).toMatchObject({
      legs: {},
      lexicalMode: {},
      coverage: null,
      truncated: { fused: true },
      page: { offset: 0, nextOffset: 3 },
      count: { matched: 13, capped: false, basis: "filters" },
      guidance: "13 pass the filters; 3 shown; pass offset 3 to read on.",
    });
    expect(checkEnvelope(r, { paging: true })).toEqual([]);
    const last = await run({ query: "", limit: 3, offset: 12, filters: { surface: "notes" } });
    expect(slugs(last.fused)).toEqual(["roof-notes"]);
    expect(last).toMatchObject({ page: { nextOffset: null }, truncated: { fused: false } });
    const { sourceDateOf: _none, paging: _off, ...plain } = deps;
    const byId = await searchTool(plain, { query: "", limit: 20, filters: { surface: "notes" } });
    const ids = byId.fused.map((h) => h.entityId);
    expect(ids).toEqual([...ids].sort());
    expect(byId.truncated).toMatchObject({ fused: false });
    expect(byId).not.toHaveProperty("page");
  });
});

describe("count", () => {
  const count = async (query: string, over: Partial<SearchInput> = {}, countCap = 200) => {
    return (await run({ query, count: true, ...over }, { paging: { countCap } })).count;
  };
  test("counts each record once, by words or name, in the form that ran", async () => {
    const every = { capped: false, basis: "lexical-all" } as const;
    expect(await count("glaze firing")).toEqual({ matched: 25, ...every });
    expect(await count("glaze firing", { offset: 10 })).toEqual({ matched: 25, ...every });
    expect(await count("glaze firing", { filters: { surface: "chat" } })).toEqual({
      matched: 12,
      ...every,
    });
    expect(await count("glaze firing", { kinds: ["person"] })).toMatchObject({ matched: 0 });
    // No record holds every word, so any word counts.
    expect(await count("glaze zeppelin")).toEqual({
      matched: 28,
      capped: false,
      basis: "lexical-any",
    });
  });

  test("is exact at the cap and says at least above it", async () => {
    expect(await count("glaze firing", {}, 25)).toMatchObject({ matched: 25, capped: false });
    expect(await count("glaze firing", {}, 24)).toMatchObject({ matched: 24, capped: true });
  });
});
