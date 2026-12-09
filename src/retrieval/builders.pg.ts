// The retrieval builders run against Postgres on every transactor kind:
// each statement they build parses, binds, and answers what its doc says.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import {
  allThenAny,
  bm25IndexesFound,
  type Fragment,
  lexemesOf,
  lexicalRanked,
  sql,
  trusted,
  tsquery,
  tsqueryAnyOfLexemes,
  vectorRanked,
} from "./index.ts";

const db = openTestTransactor();
const s = `retrieval_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const docs = trusted(`"${s}".docs`);
const run = <T>(f: Fragment) => db.transactor.sql.unsafe<T>(f.text, f.params);

const ROWS = [
  {
    id: 1,
    title: "Harbor lights",
    body: "The harbor lights were repaired after the storm.",
    v: [1, 0],
  },
  { id: 2, title: "Storm report", body: "A storm closed the harbor for two days.", v: [0.9, 0.1] },
  { id: 3, title: "Garden notes", body: "Tomatoes and beans in the north garden.", v: [0, 1] },
  { id: 4, title: "Lights budget", body: "Budget for new lights in the garden.", v: [0.5, 0.5] },
];

beforeAll(async () => {
  const q = db.transactor.sql;
  await q.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
  await q.unsafe(`CREATE SCHEMA "${s}"`);
  await q.unsafe(`CREATE TABLE "${s}".docs (
    id int PRIMARY KEY, title text NOT NULL, body text NOT NULL,
    tsv_en tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || body)) STORED,
    emb vector(2) NOT NULL, emb_half halfvec(2) NOT NULL)`);
  await q.unsafe(`CREATE INDEX docs_tsv_en ON "${s}".docs USING gin (tsv_en)`);
  for (const r of ROWS) {
    const lit = `[${r.v.join(",")}]`;
    await q.unsafe(
      `INSERT INTO "${s}".docs (id, title, body, emb, emb_half) VALUES ($1, $2, $3, $4::vector, $4::halfvec)`,
      [r.id, r.title, r.body, lit],
    );
  }
});

afterAll(async () => {
  await db.transactor.sql.unsafe(`DROP SCHEMA "${s}" CASCADE`);
  await db.close();
});

const ranked = (query: Fragment, limit = 10) =>
  lexicalRanked({
    select: sql`d.id`,
    from: sql`${docs} d`,
    documents: [{ match: sql`d.tsv_en`, query }],
    tiebreak: sql`d.id`,
    limit,
  });

const ids = (rows: { id: number }[]) => rows.map((r) => Number(r.id));

describe("lexical", () => {
  test("all needs every word; both any spellings take one", async () => {
    const o = { config: "english" };
    expect(ids(await run(ranked(tsquery("harbor storm", "all", o))))).toEqual([2, 1]);
    expect(await run(ranked(tsquery("harbor garden", "all", o)))).toEqual([]);
    const cast = ids(await run(ranked(tsquery("harbor garden", "any", o))));
    const reparse = ids(
      await run(ranked(tsquery("harbor garden", "any", { ...o, anySpelling: "reparse" }))),
    );
    expect(cast.sort()).toEqual([1, 2, 3, 4]);
    expect(reparse.sort()).toEqual([1, 2, 3, 4]);
  });

  test("the lexemes spelling runs from lexemesOf's answer", async () => {
    const [row] = await run<{ lexemes: string[] }>(
      sql`SELECT ${lexemesOf("Harbor GARDEN harbor", { config: "english" })} AS lexemes`,
    );
    const lexemes = [...(row?.lexemes ?? [])].sort();
    expect(lexemes).toEqual(["garden", "harbor"]);
    expect(ids(await run(ranked(tsqueryAnyOfLexemes(lexemes, "english")))).sort()).toEqual([
      1, 2, 3, 4,
    ]);
    expect(await run(ranked(tsqueryAnyOfLexemes([], "english")))).toEqual([]);
  });

  test("normalize wraps the query text", async () => {
    const f = ranked(tsquery("HARBOR", "all", { config: "simple", normalize: "lower" }));
    expect(f.text).toContain("lower($1)");
    expect(ids(await run(f)).length).toBeGreaterThan(0);
  });

  test("rank function, normalization and the limit", async () => {
    const f = lexicalRanked({
      select: sql`d.id`,
      from: sql`${docs} d`,
      documents: [{ match: sql`d.tsv_en`, query: tsquery("lights", "all", { config: "english" }) }],
      where: sql`d.id <> ${4}`,
      rankFunction: "ts_rank",
      normalization: 1,
      rankAs: "score",
      limit: 1,
    });
    const rows = await run<{ id: number; score: number }>(f);
    expect(ids(rows)).toEqual([1]);
    expect(typeof Number(rows[0]?.score)).toBe("number");
  });

  test("allThenAny over a real leg reports the form", async () => {
    const leg = (q: string) =>
      allThenAny((form) => run<{ id: number }>(ranked(tsquery(q, form, { config: "english" }))));
    expect((await leg("harbor storm")).mode).toBe("all");
    const loose = await leg("harbor beans");
    expect(loose.mode).toBe("any");
    expect(ids([...loose.items]).sort()).toEqual([1, 2, 3]);
  });
});

describe("vector", () => {
  for (const cast of ["vector", "halfvec"] as const) {
    test(`nearest first on ${cast}, scope inside the statement`, async () => {
      const column = sql`${trusted(cast === "vector" ? "d.emb" : "d.emb_half")}`;
      const near = await run<{ id: number; similarity: number }>(
        vectorRanked({
          select: sql`d.id`,
          from: sql`${docs} d`,
          column,
          vector: [1, 0],
          cast,
          score: "similarity",
          tiebreak: sql`d.id`,
          limit: 2,
        }),
      );
      expect(ids(near)).toEqual([1, 2]);
      expect(Number(near[0]?.similarity)).toBeCloseTo(1, 3);
      const scoped = await run<{ id: number; distance: number }>(
        vectorRanked({
          select: sql`d.id`,
          from: sql`${docs} d`,
          column,
          vector: "[1,0]",
          cast,
          where: sql`d.title LIKE ${"%garden%"} OR d.id = ${3}`,
          score: "distance",
          limit: 5,
        }),
      );
      expect(ids(scoped)).toEqual([3]);
      expect(Number(scoped[0]?.distance)).toBeCloseTo(1, 3);
    });
  }
});

test("bm25IndexesFound matches name and column (gin stands in for the access method)", async () => {
  const [row] = await run<{ found: string[] }>(
    sql`SELECT ${bm25IndexesFound({
      table: `${s}.docs`,
      indexes: [
        { name: "docs_tsv_en", column: "tsv_en" },
        { name: "docs_tsv_es", column: "tsv_es" },
      ],
      accessMethod: "gin",
    })} AS found`,
  );
  expect(row?.found).toEqual(["docs_tsv_en"]);
  const [none] = await run<{ found: string[] }>(
    sql`SELECT ${bm25IndexesFound({
      table: `${s}.docs`,
      indexes: [{ name: "docs_tsv_en", column: "title" }],
      accessMethod: "gin",
    })} AS found`,
  );
  expect(none?.found).toEqual([]);
});
