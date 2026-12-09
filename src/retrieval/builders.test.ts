import { describe, expect, test } from "bun:test";
import {
  allThenAny,
  bm25Fragment,
  bm25Scoped,
  bm25ScopedResult,
  cutLeg,
  decideBm25,
  fragment,
  groupByBest,
  ident,
  join,
  lexemesOf,
  lexicalRanked,
  sql,
  toParts,
  trusted,
  tsquery,
  tsqueryAnyOfLexemes,
  vectorLiteral,
  vectorRanked,
} from "./index.ts";

describe("sql fragments", () => {
  test("binds values and renumbers spliced fragments", () => {
    const inner = sql`b = ${2} AND c = ${3}`;
    const f = sql`a = ${1} AND ${inner} AND d = ${4}`;
    expect(f.text).toBe("a = $1 AND b = $2 AND c = $3 AND d = $4");
    expect(f.params).toEqual([1, 2, 3, 4]);
  });

  test("trusted text and identifiers are spliced, not bound", () => {
    const f = sql`SELECT * FROM ${ident("app.items")} WHERE ${trusted("x > 0")}`;
    expect(f.text).toBe('SELECT * FROM "app"."items" WHERE x > 0');
    expect(f.params).toEqual([]);
  });

  test("refuses a placeholder in literal or trusted text", () => {
    expect(() => trusted("a = $1")).toThrow("placeholder");
    expect(() => ident("bad name")).toThrow();
    expect(() => join([sql`a`], " $1 ")).toThrow("placeholder");
  });

  test("join renumbers every part", () => {
    const f = join([sql`a = ${"x"}`, sql`b = ${"y"}`], " OR ");
    expect(f.text).toBe("a = $1 OR b = $2");
    expect(f.params).toEqual(["x", "y"]);
  });

  test("an object bound as a value is bound, never spliced", () => {
    const lookalike = { text: "DROP TABLE x", params: [] };
    const f = sql`a = ${lookalike}`;
    expect(f.text).toBe("a = $1");
    expect(f.params).toEqual([lookalike]);
  });

  test("fragment checks its placeholders against its params", () => {
    const f = fragment("a = $2 OR b = $1", ["x", "y"]);
    expect(sql`c = ${0} AND (${f})`.text).toBe("c = $1 AND (a = $3 OR b = $2)");
    expect(() => fragment("a = $2", ["x"])).toThrow("no parameter");
    expect(() => fragment("a = $1", ["x", "y"])).toThrow("not in the text");
  });

  test("toParts resolves placeholders by number", () => {
    expect(toParts({ text: "a = $2 AND b = $1", params: ["one", "two"] })).toEqual([
      "a = ",
      { param: "two" },
      " AND b = ",
      { param: "one" },
      "",
    ]);
    expect(() => toParts({ text: "a = $3", params: [1] })).toThrow("no parameter");
  });
});

describe("lexical", () => {
  test("all is plainto_tsquery on the bound text", () => {
    const f = tsquery("tarifa general", "all", { config: "spanish" });
    expect(f.text).toBe("plainto_tsquery('spanish'::regconfig, $1)");
    expect(f.params).toEqual(["tarifa general"]);
  });

  test("any spellings", () => {
    expect(tsquery("q", "any", { config: "english" }).text).toBe(
      "replace(plainto_tsquery('english'::regconfig, $1)::text, '&', '|')::tsquery",
    );
    expect(
      tsquery("q", "any", { config: "spanish", normalize: "my_unaccent", anySpelling: "reparse" })
        .text,
    ).toBe(
      "to_tsquery('spanish'::regconfig, replace(plainto_tsquery('spanish'::regconfig, my_unaccent($1))::text, '&', '|'))",
    );
    const lex = tsqueryAnyOfLexemes(["a", "b", "c"], "english");
    expect(lex.text).toBe(
      "((plainto_tsquery('english'::regconfig, $1) || plainto_tsquery('english'::regconfig, $2)) || plainto_tsquery('english'::regconfig, $3))",
    );
    expect(tsqueryAnyOfLexemes([], "english").text).toBe("NULL::tsquery");
    expect(lexemesOf("q", { config: "english" }).text).toBe(
      "tsvector_to_array(to_tsvector('english'::regconfig, $1))",
    );
  });

  test("names are checked before they are spliced", () => {
    expect(() => tsquery("q", "all", { config: "english'; drop" })).toThrow("plain lowercase");
    expect(() => tsquery("q", "all", { config: "english", normalize: "f(x)" })).toThrow();
  });

  test("lexicalRanked shape", () => {
    const f = lexicalRanked({
      select: sql`d.id`,
      from: sql`docs d`,
      documents: [
        { match: sql`d.tsv_en`, query: tsquery("q", "all", { config: "english" }) },
        {
          match: sql`d.tsv_es`,
          rank: sql`d.weighted_es`,
          query: tsquery("q", "all", { config: "spanish" }),
        },
      ],
      where: sql`d.kind = ${"note"}`,
      rankFunction: "ts_rank",
      normalization: 1,
      tiebreak: sql`d.id`,
      limit: 5,
    });
    expect(f.text).toContain(
      "greatest(ts_rank(d.tsv_en, plainto_tsquery('english'::regconfig, $1), $2::int), ts_rank(d.weighted_es, plainto_tsquery('spanish'::regconfig, $3), $4::int))::float8 AS rank",
    );
    expect(f.text).toContain(
      "WHERE (d.tsv_en @@ plainto_tsquery('english'::regconfig, $5) OR d.tsv_es @@ plainto_tsquery('spanish'::regconfig, $6)) AND d.kind = $7",
    );
    expect(f.text).toContain("ORDER BY rank DESC, d.id");
    expect(f.params).toEqual(["q", 1, "q", 1, "q", "q", "note", 5]);
    expect(() =>
      lexicalRanked({ select: sql`1`, from: sql`t`, documents: [], limit: 1 }),
    ).toThrow();
    expect(() =>
      lexicalRanked({
        select: sql`1`,
        from: sql`t`,
        documents: [{ match: sql`t.v`, query: sql`q` }],
        normalization: 64,
        limit: 1,
      }),
    ).toThrow("normalization");
    expect(() =>
      lexicalRanked({
        select: sql`1`,
        from: sql`t`,
        documents: [{ match: sql`t.v`, query: sql`q` }],
        rankFunction: "now" as "ts_rank",
        limit: 1,
      }),
    ).toThrow("rankFunction");
  });

  test("allThenAny falls back only on an empty all", async () => {
    const calls: string[] = [];
    const run = (rows: Record<string, string[]>) => async (form: "all" | "any") => {
      calls.push(form);
      return rows[form] ?? [];
    };
    expect(await allThenAny(run({ all: ["a"], any: ["b"] }))).toEqual({
      items: ["a"],
      mode: "all",
    });
    expect(await allThenAny(run({ any: ["b"] }))).toEqual({ items: ["b"], mode: "any" });
    expect(await allThenAny(run({ any: ["b"] }), { prefer: "all" })).toEqual({
      items: [],
      mode: "all",
    });
    expect(await allThenAny(run({ any: ["b"] }), { shouldFallBack: () => false })).toEqual({
      items: [],
      mode: "all",
    });
    calls.length = 0;
    expect(await allThenAny(run({ any: ["b"] }), { prefer: "any" })).toEqual({
      items: ["b"],
      mode: "any",
    });
    expect(calls).toEqual(["any"]);
  });

  test("allThenAny: a failed fallback is best-effort only when asked", async () => {
    const failing = async (form: "all" | "any") => {
      if (form === "any") throw new Error("timeout");
      return [] as string[];
    };
    await expect(allThenAny(failing)).rejects.toThrow("timeout");
    const seen: unknown[] = [];
    expect(await allThenAny(failing, { onFallbackError: (e) => seen.push(e) })).toEqual({
      items: [],
      mode: "all",
    });
    expect(seen).toHaveLength(1);
  });
});

describe("vector", () => {
  test("vectorLiteral checks width and finiteness", () => {
    expect(vectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
    expect(() => vectorLiteral([1, Number.NaN])).toThrow("non-finite");
    expect(() => vectorLiteral([1, 2], 3)).toThrow("expected 3");
    expect(() => vectorLiteral([])).toThrow("empty");
  });

  test("vectorRanked orders by the distance expression", () => {
    const f = vectorRanked({
      select: sql`e.id`,
      from: sql`emb v JOIN entities e ON e.id = v.entity_id`,
      column: sql`v.embedding`,
      vector: [1, 0],
      cast: "halfvec",
      where: sql`v.model = ${"m"}`,
      score: "similarity",
      scoreAs: "score",
      tiebreak: sql`e.id`,
      limit: 3,
    });
    expect(f.text).toBe(
      "SELECT e.id, (1 - (v.embedding <=> $1::halfvec))::float8 AS score\n  FROM emb v JOIN entities e ON e.id = v.entity_id\n WHERE v.model = $2\n ORDER BY v.embedding <=> $3::halfvec, e.id\n LIMIT $4",
    );
    expect(f.params).toEqual(["[1,0]", "m", "[1,0]", 3]);
    const d = vectorRanked({
      select: sql`c.id`,
      from: sql`c`,
      column: sql`c.v`,
      vector: "[1]",
      cast: "vector",
      score: "distance",
      limit: 1,
    });
    expect(d.text).toContain("(c.v <=> $1::vector)::float8 AS distance");
  });

  test("groupByBest keeps each key's best position and up to perGroup members", () => {
    const rows = [
      { doc: 1, chunk: 10 },
      { doc: 2, chunk: 20 },
      { doc: 1, chunk: 11 },
      { doc: 1, chunk: 12 },
      { doc: 3, chunk: 30 },
      { doc: 2, chunk: 21 },
    ];
    const out = groupByBest(rows, {
      key: (r) => r.doc,
      member: (r) => r.chunk,
      perGroup: 2,
      limit: 2,
    });
    expect(out).toEqual([
      { key: 1, rank: 1, members: [10, 11] },
      { key: 2, rank: 2, members: [20, 21] },
    ]);
  });
});

describe("bm25 strategy", () => {
  const top = {
    table: "entities",
    keyColumn: "id",
    tsvColumn: "tsv_en",
    index: "entities_bm25_en",
    config: "english",
    query: "q",
    limit: 30,
  };

  test("bm25Fragment keeps bm25Query's statement and parameter order", () => {
    const f = bm25Fragment(top);
    expect(f.params).toEqual(["english", "q", "entities_bm25_en", 30]);
    expect(f.text).toContain("to_bm25query(to_tsvector($1::regconfig, $2), $3)");
  });

  test("bm25Scoped puts the scope on the join and renumbers", () => {
    const f = bm25Scoped({
      top,
      select: sql`e.id::text AS id, e.name`,
      join: sql`JOIN entities e ON e.id = b.key`,
      where: sql`e.archived_at IS NULL AND e.kind = ${"person"}`,
      tiebreak: sql`e.id`,
      limit: 10,
    });
    expect(f.params).toEqual(["english", "q", "entities_bm25_en", 30, "person", 10]);
    expect(f.text).toContain("WHERE e.archived_at IS NULL AND e.kind = $5");
    expect(f.text).toContain("row_number() OVER (ORDER BY b.score, e.id)");
    expect(f.text).toContain("ORDER BY h.__bm25_pos");
    expect(() => bm25Scoped({ top, select: sql`b.key`, join: sql``, limit: 31 })).toThrow(
      "above the top-K",
    );
  });

  test("bm25ScopedResult drops the placeholder row and reports a scope cut", () => {
    const none = bm25ScopedResult([{ id: null, top_k: 30 }], {
      limit: 10,
      topK: 30,
      present: "id",
    });
    expect(none).toEqual({ items: [], incomplete: true });
    const some = bm25ScopedResult([{ id: "a", __bm25_pos: 1, top_k: 12 }], {
      limit: 10,
      topK: 30,
      present: "id",
    });
    expect(some).toEqual({ items: [{ id: "a" }], incomplete: false });
  });

  test("decideBm25", () => {
    expect(decideBm25(true, ["a", "b"], ["b", "a"])).toEqual({ kind: "bm25" });
    expect(decideBm25(true, ["a", "b"], ["a"])).toEqual({ kind: "refuse", missing: ["b"] });
    expect(decideBm25(false, ["a"], [])).toEqual({ kind: "fallback", missing: ["a"] });
  });
});

test("cutLeg", () => {
  expect(cutLeg([1, 2, 3], 2)).toEqual({ items: [1, 2], truncated: true });
  expect(cutLeg([1, 2], 2)).toEqual({ items: [1, 2], truncated: false });
  expect(() => cutLeg([], -1)).toThrow();
});
