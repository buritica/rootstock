import { describe, expect, test } from "bun:test";
import type { Sql } from "../db/index.ts";
import { runLegs, searchPipeline, sql } from "../retrieval/index.ts";
import type { Embedder } from "./chunks.ts";
import {
  entityLexicalLeg,
  type GraphLegInput,
  graphPoolLeg,
  passageLexicalLeg,
  type VectorLegOptions,
  vectorLeg,
} from "./legs.ts";
import { search } from "./read.ts";
import { type GraphSpec, graphSpec } from "./schema.ts";
import { defineVocabulary } from "./vocabulary.ts";

// `search` and the built-in legs against a fake Sql that records every
// statement (no database): the statement order, params and result shape are
// the contract, so a reordered stage or a lost param fails here.

const DIMS = 4;
const spec: GraphSpec = graphSpec({
  schema: "g",
  vocabulary: defineVocabulary({ kinds: [{ name: "tool", meaning: "A tool." }], surfaces: ["s"] }),
  languages: [{ code: "en", config: "english" }],
  dims: DIMS,
});

type Kind = "entities" | "passages" | "coverage" | "vector";
type Event =
  | {
      readonly kind: Kind;
      readonly form: "all" | "any" | null;
      readonly text: string;
      readonly params: unknown[];
    }
  | { readonly kind: "embed"; readonly texts: readonly string[] };

function classify(text: string): Kind {
  if (text.includes("<=>")) return "vector";
  if (text.includes("count(*)")) return "coverage";
  if (text.includes('"chunks"')) return "passages";
  if (text.includes('"entities"')) return "entities";
  throw new Error(`unexpected statement: ${text}`);
}

interface FakeOptions {
  /** Rows each leg's statement answers (default 1). */
  readonly rows?: Partial<Record<"entities" | "passages" | "vector", number>>;
  /** Legs whose `all` form answers nothing, so `all-then-any` falls back. */
  readonly emptyAll?: readonly ("entities" | "passages")[];
  /** What the vector statement says it looked at, and whether the table holds more. */
  readonly returned?: number;
  readonly more?: boolean;
}

function fakeDb(log: Event[], o: FakeOptions = {}): Sql {
  const unsafe = async (text: string, params: readonly unknown[] = []) => {
    const kind = classify(text);
    const form = kind === "entities" || kind === "passages" ? lexicalForm(text) : null;
    log.push({ kind, form, text, params: [...params] });
    if (kind === "coverage") return [{ chunks: 7, embedded: 5 }];
    if (form === "all" && o.emptyAll?.includes(kind as "entities" | "passages")) return [];
    const n = o.rows?.[kind] ?? 1;
    const counts = { returned: o.returned ?? n, more: o.more ?? false };
    if (kind === "vector" && n === 0) return [{ entity_id: null, ...counts }];
    return Array.from({ length: n }, (_, i) => ({
      entity_id: `${kind}-${i}`,
      kind: "tool",
      slug: `${kind}-${i}`,
      name: `${kind} ${i}`,
      score: 1 - i / 10,
      ...(kind === "vector" ? counts : {}),
      ...(kind === "entities" ? {} : { idx: i, text: `t${i}`, char_start: 0, char_end: 2 }),
    }));
  };
  return Object.assign(
    async () => {
      throw new Error("search sends only unsafe statements");
    },
    { unsafe },
  ) as unknown as Sql;
}

function lexicalForm(text: string): "all" | "any" {
  return text.includes("'&', '|'") ? "any" : "all";
}

function embedderOf(
  log: Event[],
  embed: (texts: readonly string[]) => Promise<readonly (readonly number[])[]> = async (texts) =>
    texts.map(() => Array(DIMS).fill(0.5)),
  dims = DIMS,
): Embedder {
  return {
    model: "fake-model",
    dims,
    embed: async (texts) => {
      log.push({ kind: "embed", texts });
      return embed(texts);
    },
  };
}

const kinds = (log: Event[]) =>
  log.map((e) => ("form" in e && e.form ? `${e.kind}:${e.form}` : e.kind));
const statements = (log: Event[]) =>
  log.filter((e): e is Extract<Event, { params: unknown[] }> => e.kind !== "embed");

describe("search: statement order and params", () => {
  test("with an embedder: entities, passages, coverage, embed, vector", async () => {
    const log: Event[] = [];
    const r = await search(fakeDb(log), spec, "red hammer", {
      limit: 3,
      embedder: embedderOf(log),
    });
    expect(kinds(log)).toEqual(["entities:all", "passages:all", "coverage", "embed", "vector"]);
    const [ent, pas, cov, vec] = statements(log);
    expect(ent?.params).toContain("red hammer");
    expect(ent?.params).toContain("[]");
    expect(pas?.params).toContain("red hammer");
    expect(cov?.params).toEqual(["fake-model"]);
    expect(vec?.params).toContain("fake-model");
    expect(vec?.params).toContain("[]");
    expect(log[3]).toEqual({ kind: "embed", texts: ["red hammer"] });
    expect(Object.keys(r.legs)).toEqual(["entities", "passages", "vector"]);
    expect(Object.keys(r.truncated)).toEqual(["entities", "passages", "vector"]);
    expect(Object.keys(r)).toEqual(["legs", "fused", "truncated", "lexicalMode", "coverage"]);
    expect(r.lexicalMode).toEqual({ entities: "all", passages: "all" });
    expect(r.coverage).toEqual({ chunks: 7, embedded: 5, queryEmbedded: true });
  });

  test("an empty `all` form falls back to `any` with a second statement, and lexicalMode says so", async () => {
    const log: Event[] = [];
    const r = await search(fakeDb(log, { emptyAll: ["entities", "passages"] }), spec, "q", {
      limit: 3,
      embedder: embedderOf(log),
    });
    expect(kinds(log)).toEqual([
      "entities:all",
      "entities:any",
      "passages:all",
      "passages:any",
      "coverage",
      "embed",
      "vector",
    ]);
    expect(r.lexicalMode).toEqual({ entities: "any", passages: "any" });
    expect(r.legs.entities).toHaveLength(1);
  });

  test("the kind filter is passed as its JSON text", async () => {
    const log: Event[] = [];
    await search(fakeDb(log), spec, "q", { limit: 3, kinds: ["tool"], embedder: embedderOf(log) });
    for (const s of statements(log).filter((s) => s.kind !== "coverage")) {
      expect(s.params).toContain('["tool"]');
    }
  });

  test("without an embedder: three statements, coverage for model '', no vector key", async () => {
    const log: Event[] = [];
    const r = await search(fakeDb(log), spec, "q", { limit: 3, embedder: null });
    expect(kinds(log)).toEqual(["entities:all", "passages:all", "coverage"]);
    expect(statements(log)[2]?.params).toEqual([""]);
    expect(Object.keys(r.legs)).toEqual(["entities", "passages"]);
    expect(Object.keys(r.truncated)).toEqual(["entities", "passages"]);
    expect(r.coverage.queryEmbedded).toBeNull();
  });

  test("an embedder that throws: onEmbedError once, no vector statement or key, queryEmbedded false", async () => {
    const log: Event[] = [];
    const boom = new Error("revoked key");
    const seen: unknown[] = [];
    const r = await search(fakeDb(log), spec, "q", {
      limit: 3,
      embedder: embedderOf(log, async () => {
        throw boom;
      }),
      onEmbedError: (e) => seen.push(e),
    });
    expect(seen).toEqual([boom]);
    expect(kinds(log)).toEqual(["entities:all", "passages:all", "coverage", "embed"]);
    expect(Object.keys(r.legs)).toEqual(["entities", "passages"]);
    expect(Object.keys(r.truncated)).toEqual(["entities", "passages"]);
    expect(r.coverage.queryEmbedded).toBe(false);
  });

  test("a non-finite query vector answers like a failed embed", async () => {
    const log: Event[] = [];
    const seen: unknown[] = [];
    const r = await search(fakeDb(log), spec, "q", {
      limit: 3,
      embedder: embedderOf(log, async () => [[0, Number.NaN, 0, 0]]),
      onEmbedError: (e) => seen.push(e),
    });
    expect(seen).toHaveLength(1);
    expect(String(seen[0])).toContain("search: the query vector is not 4 finite numbers");
    expect(kinds(log)).toEqual(["entities:all", "passages:all", "coverage", "embed"]);
    expect(Object.keys(r.legs)).toEqual(["entities", "passages"]);
    expect(Object.keys(r.truncated)).toEqual(["entities", "passages"]);
    expect(r.coverage.queryEmbedded).toBe(false);
  });

  test("a wrong-width embedder throws after the coverage count, before any embed", async () => {
    const log: Event[] = [];
    await expect(
      search(fakeDb(log), spec, "q", { limit: 3, embedder: embedderOf(log, undefined, DIMS + 1) }),
    ).rejects.toThrow("search: embedder fake-model has 5 dims, the graph 4");
    expect(kinds(log)).toEqual(["entities:all", "passages:all", "coverage"]);
  });

  test("a leg that answers limit + 1 rows is cut to limit and reported truncated", async () => {
    const log: Event[] = [];
    const r = await search(
      fakeDb(log, { rows: { entities: 3, passages: 2, vector: 3 } }),
      spec,
      "q",
      {
        limit: 2,
        embedder: embedderOf(log),
      },
    );
    expect(r.legs.entities).toHaveLength(2);
    expect(r.legs.vector).toHaveLength(2);
    expect(r.legs.passages).toHaveLength(2);
    expect(r.truncated).toEqual({ entities: true, passages: false, vector: true });
    // Each leg is asked for limit + 1.
    for (const s of statements(log).filter((s) => s.kind !== "coverage")) {
      expect(s.params).toContain(3);
    }
  });
});

describe("built-in legs read the query from the run's ctx", () => {
  test("through runLegs: lexical legs answer, vectorLeg is absent without an embedder", async () => {
    const log: Event[] = [];
    const ctx: GraphLegInput = { db: fakeDb(log), query: "saw" };
    const legs = await runLegs(
      ctx,
      {
        entities: entityLexicalLeg(spec),
        passages: passageLexicalLeg(spec, "any"),
        vector: vectorLeg(spec, null),
      },
      { limit: 5 },
    );
    expect(Object.keys(legs)).toEqual(["entities", "passages"]);
    expect(legs.passages?.side.mode).toBe("any");
    expect(kinds(log)).toEqual(["entities:all", "passages:any"]);
    for (const s of statements(log)) expect(s.params).toContain("saw");
  });

  test("a failed embed puts the error on the vector leg's side; search's result does not carry it", async () => {
    const log: Event[] = [];
    const boom = new Error("revoked key");
    const throwing = embedderOf(log, async () => {
      throw boom;
    });
    // No onEmbedError: the side alone carries the error.
    const legs = await runLegs(
      { db: fakeDb(log), query: "q" } as GraphLegInput,
      { vector: vectorLeg(spec, throwing) },
      { limit: 3 },
    );
    expect(legs.vector).toEqual({
      items: [],
      truncated: false,
      side: { queryEmbedded: false, embedError: boom },
    });
    const r = await search(fakeDb(log), spec, "q", { limit: 3, embedder: throwing });
    expect(r.coverage).toEqual({ chunks: 7, embedded: 5, queryEmbedded: false });
    expect(JSON.stringify(r)).not.toContain("embedError");
  });

  test("vectorLeg answers null without an embedder", async () => {
    const log: Event[] = [];
    expect(await vectorLeg(spec, null).run({ db: fakeDb(log), query: "q" }, 3)).toBeNull();
    expect(log).toEqual([]);
  });

  test("a searchPipeline built once runs each query with its own statements", async () => {
    const log: Event[] = [];
    const db = fakeDb(log);
    const embedder = embedderOf(log);
    const run = searchPipeline({
      prepare: async (query: string) => ({ ctx: { db, query } as GraphLegInput, limit: 2 }),
      legs: {
        entities: entityLexicalLeg(spec),
        passages: passageLexicalLeg(spec),
        vector: vectorLeg(spec, embedder),
      },
      finish: async (_ctx, legs) => legs,
    });
    await run("first query");
    const first = [...log];
    log.length = 0;
    await run("second query");
    const second = [...log];
    for (const [events, query, other] of [
      [first, "first query", "second query"],
      [second, "second query", "first query"],
    ] as const) {
      expect(kinds(events)).toEqual(["entities:all", "passages:all", "embed", "vector"]);
      for (const s of statements(events).filter((s) => s.kind !== "vector")) {
        expect(s.params).toContain(query);
        expect(s.params).not.toContain(other);
      }
      expect(events.find((e) => e.kind === "embed")).toEqual({ kind: "embed", texts: [query] });
    }
  });
});

// What the statements answer is pool-leg.pg.ts's; here, what is refused before any runs.
test("graphPoolLeg refuses a spec the graph does not have, when it is built", () => {
  const links = [{ relType: "ABOUT", pageIs: "target" }] as const;
  expect(() => graphPoolLeg(spec, { pageKinds: ["person"], links })).not.toThrow();
  expect(() => graphPoolLeg(spec, { pageKinds: [], links })).toThrow(/at least one page kind/);
  expect(() => graphPoolLeg(spec, { pageKinds: ["person"], links: [] })).toThrow(
    /at least one link/,
  );
  expect(() => graphPoolLeg(spec, { pageKinds: ["persn"], links })).toThrow(/unknown kind "persn"/);
  expect(() =>
    graphPoolLeg(spec, { pageKinds: ["person"], links: [{ relType: "NOPE", pageIs: "source" }] }),
  ).toThrow(/unknown edge type "NOPE"/);
  expect(() => graphPoolLeg(spec, { pageKinds: ["person"], links, limits: { pages: 0 } })).toThrow(
    /limits.pages must be a positive integer/,
  );
});

describe("vectorLeg: statement shape", () => {
  const sent = async (take: number, options?: VectorLegOptions) => {
    const log: Event[] = [];
    const leg = vectorLeg(spec, embedderOf(log), undefined, options);
    await leg.run({ db: fakeDb(log), query: "q" }, take);
    const [statement] = statements(log);
    if (!statement) throw new Error("the leg sent no statement");
    return statement;
  };

  test("orders the embeddings table alone by distance, and joins chunks and entities after the cut", async () => {
    const { text, params } = await sent(11);
    const inner = text.slice(text.indexOf("MATERIALIZED (") + 14, text.indexOf("), hits AS"));
    // The inner scan names no other table and orders by distance alone, so an index can serve it.
    expect(inner).toContain('"chunk_embeddings" v');
    expect(inner).not.toContain('"chunks"');
    expect(inner).not.toContain('"entities"');
    expect(inner).toMatch(/ORDER BY v\.embedding <=> \$\d+::halfvec\n LIMIT \$4$/);
    expect(params[3]).toBe(44);
    // Filters and the tiebreak sit outside, after the cut.
    const outer = text.slice(text.indexOf("), hits AS"));
    expect(outer).toContain("e.archived_at IS NULL");
    expect(outer).toContain("ORDER BY n.distance, e.id, c.idx");
    expect(outer).toMatch(/LIMIT \$7\n/);
    expect(params[6]).toBe(11);
    expect(params).toContain("fake-model");
  });

  test("candidates sets the inner limit and is checked", async () => {
    expect((await sent(5, { candidates: (t) => t + 100 })).params[3]).toBe(105);
    const log: Event[] = [];
    for (const bad of [2, 5.5, Number.NaN]) {
      const leg = vectorLeg(spec, embedderOf(log), undefined, { candidates: () => bad });
      await expect(leg.run({ db: fakeDb(log), query: "q" }, 5)).rejects.toThrow(/candidates\(5\)/);
    }
    expect(log).toEqual([]); // refused before the paid embed
  });

  test("the side carries the counts, also for an empty list", async () => {
    const db = fakeDb([], { rows: { vector: 0 }, returned: 19, more: true });
    const out = await vectorLeg(spec, embedderOf([])).run({ db, query: "q" }, 5);
    expect(out?.rows).toEqual([]);
    expect(out?.side).toEqual({ queryEmbedded: true, incomplete: true, asked: 20, returned: 19 });
  });

  test("candidates is told the run's kinds and whether it has a filter", async () => {
    const log: Event[] = [];
    const candidates = (take: number, kinds?: readonly string[], filtered?: boolean) =>
      take * (kinds ? 50 : filtered ? 60 : 4);
    const leg = vectorLeg(spec, embedderOf(log), undefined, { candidates });
    const plain = await leg.run({ db: fakeDb(log), query: "q" }, 5);
    const narrow = await leg.run({ db: fakeDb(log), query: "q", kinds: ["event"] }, 5);
    const run = { db: fakeDb(log), query: "q", filter: sql`e.slug = ${"s"}` };
    const filtered = await leg.run(run, 5);
    expect([plain, narrow, filtered].map((r) => r?.side.asked)).toEqual([20, 250, 300]);
  });

  test("search says truncated.vector when the nearest vectors ran out, and takes candidates", async () => {
    const log: Event[] = [];
    const db = fakeDb(log, { rows: { vector: 0 }, more: true });
    const embedder = embedderOf(log);
    const r = await search(db, spec, "q", { limit: 3, embedder, candidates: () => 99 });
    expect(r.legs.vector).toEqual([]);
    expect(r.truncated.vector).toBe(true);
    expect(statements(log).at(-1)?.params[3]).toBe(99);
    const whole = await search(fakeDb(log, { rows: { vector: 0 } }), spec, "q", {
      limit: 3,
      embedder,
    });
    expect(whole.truncated.vector).toBe(false);
  });
});
