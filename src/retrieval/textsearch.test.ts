import { describe, expect, test } from "bun:test";
import { sql } from "./fragment.ts";
import { textsearchRanked } from "./textsearch.ts";

const base = {
  select: sql`chunk_id, article_id`,
  from: sql`chunks`,
  document: sql`immutable_unaccent(text)`,
  index: "chunks_bm25_es",
  query: "tarifa del IVA",
  limit: 21,
};

describe("textsearchRanked", () => {
  test("walks the index in the inner query and keeps only matches, best first", () => {
    const f = textsearchRanked(base);
    expect(f.text).toBe(`SELECT * FROM (
  SELECT chunk_id, article_id, (immutable_unaccent(text) <@> to_bm25query($1::text, 'chunks_bm25_es'))::float8 AS score
    FROM chunks
   ORDER BY immutable_unaccent(text) <@> to_bm25query($2::text, 'chunks_bm25_es')
   LIMIT $3
) bm25
 WHERE score < 0
 ORDER BY score`);
    expect(f.params).toEqual(["tarifa del IVA", "tarifa del IVA", 21]);
  });

  test("binds the query text; never splices it", () => {
    const f = textsearchRanked({ ...base, query: "'; drop table chunks; --" });
    expect(f.text).not.toContain("drop table");
    expect(f.params[0]).toBe("'; drop table chunks; --");
  });

  test("wraps the query in the normalize function on both uses", () => {
    const f = textsearchRanked({ ...base, normalize: "immutable_unaccent" });
    expect(f.text).toContain("to_bm25query(immutable_unaccent($1::text), 'chunks_bm25_es')");
    expect(f.text).toContain("to_bm25query(immutable_unaccent($2::text), 'chunks_bm25_es')");
  });

  test("adds a scope after the index scan, a score name and a tiebreak", () => {
    const f = textsearchRanked({
      ...base,
      where: sql`lang = ${"es"}`,
      scoreAs: "bm25",
      tiebreak: sql`chunk_id`,
    });
    expect(f.text).toContain("FROM chunks\n   WHERE lang = $2\n   ORDER BY");
    expect(f.text).toContain("AS bm25");
    expect(f.text).toContain(" WHERE bm25 < 0\n ORDER BY bm25, chunk_id");
    expect(f.params).toEqual(["tarifa del IVA", "es", "tarifa del IVA", 21]);
  });

  test("numbers the doubled query bind around a scope, with normalize", () => {
    const f = textsearchRanked({
      ...base,
      normalize: "immutable_unaccent",
      where: sql`lang = ${"es"}`,
    });
    expect(f.text).toContain(
      "(immutable_unaccent(text) <@> to_bm25query(immutable_unaccent($1::text)",
    );
    expect(f.text).toContain(
      "WHERE lang = $2\n   ORDER BY immutable_unaccent(text) <@> to_bm25query(immutable_unaccent($3::text)",
    );
    expect(f.params).toEqual(["tarifa del IVA", "es", "tarifa del IVA", 21]);
  });

  test("refuses names that are not plain, and a bad limit", () => {
    expect(() => textsearchRanked({ ...base, index: "x'; drop" })).toThrow(
      /^rootstock textsearch: index/,
    );
    expect(() => textsearchRanked({ ...base, normalize: "f(x)" })).toThrow(/normalize/);
    expect(() => textsearchRanked({ ...base, scoreAs: "Score" })).toThrow(/scoreAs/);
    expect(() => textsearchRanked({ ...base, limit: 0 })).toThrow(/limit/);
    expect(() => textsearchRanked({ ...base, limit: 2.5 })).toThrow(/limit/);
  });
});
