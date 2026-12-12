import { describe, expect, test } from "bun:test";
import type { Citation } from "../graph/read.ts";
import { checkEnvelope, emptyEnvelope, type Json, shapeCitations, valuesAt } from "./envelope.ts";

const cite = (entityId: string, nativeId: string, at: string, surface = "notes"): Citation => ({
  entityId,
  surface,
  nativeId,
  url: null,
  snapshotAsOf: null,
  ingestedAt: at,
});

describe("shapeCitations", () => {
  test("dedupes, follows the answer's entity order, newest first within an entity", () => {
    const r = shapeCitations(
      [
        cite("a", "1", "2026-01-01"),
        cite("b", "9", "2026-01-01"),
        cite("a", "2", "2026-03-01"),
        cite("a", "1", "2026-01-01"),
      ],
      ["b", "a"],
    );
    expect(r.citations.map((c) => `${c.entityId}${c.nativeId}`)).toEqual(["b9", "a2", "a1"]);
    expect(r.cut).toBe(false);
  });

  test("every entity keeps its first; the caps cut only extras, round by round", () => {
    const many = ["a", "b", "c"].flatMap((e) =>
      [1, 2, 3, 4].map((n) => cite(e, String(n), `2026-01-0${n}`)),
    );
    const r = shapeCitations(many, ["a", "b", "c"], { perEntity: 3, max: 4 });
    // Firsts of a, b, c, then one more for a (the round-robin's first slot).
    expect(r.citations.map((c) => `${c.entityId}${c.nativeId}`)).toEqual(["a4", "a3", "b4", "c4"]);
    expect(r.cut).toBe(true);
    // A max below the entity count still cites every entity once.
    expect(shapeCitations(many, ["a", "b", "c"], { max: 1 }).citations).toHaveLength(3);
  });

  test("a preferred source comes first, ahead of a newer one", () => {
    const r = shapeCitations(
      [cite("a", "old", "2025-01-01"), cite("a", "new", "2026-01-01")],
      ["a"],
      { perEntity: 1 },
      (c) => c.nativeId === "old",
    );
    expect(r.citations.map((c) => c.nativeId)).toEqual(["old"]);
  });

  test("an entity missing from the order is still cited, last", () => {
    const r = shapeCitations([cite("z", "1", "2026-01-01"), cite("a", "1", "2026-01-01")], ["a"]);
    expect(r.citations.map((c) => c.entityId)).toEqual(["a", "z"]);
  });
});

describe("valuesAt", () => {
  const doc: Json = {
    a: [{ b: "x" }, { b: "y" }, {}],
    m: { k1: { v: "1" }, k2: { v: "2" } },
    n: null,
  };
  test("walks keys, every element and any key", () => {
    expect(valuesAt(doc, "a[].b")).toEqual(["x", "y"]);
    expect(valuesAt(doc, "m.*.v")).toEqual(["1", "2"]);
    expect(valuesAt(doc, "n")).toEqual([null]);
    expect(valuesAt(doc, "missing.deep")).toEqual([]);
  });
});

describe("checkEnvelope", () => {
  const base = { ...emptyEnvelope() };

  test("untrusted paths must be well formed and reach text", () => {
    const answer = {
      ...base,
      entity: {
        name: "n",
        attrs: { a: ["x", 1, null] },
        url: null,
        nested: { deep: { fn: "ok" } },
      },
      untrusted: {
        fields: ["entity.name", "entity.attrs", "entity.url", "entity.gone"],
        notice: "n",
      },
    };
    expect(checkEnvelope(answer)).toEqual([]);
    expect(
      checkEnvelope({ ...answer, untrusted: { fields: ["entity..name", "a b"], notice: "n" } }),
    ).toEqual(['untrusted path "entity..name" is malformed', 'untrusted path "a b" is malformed']);
  });

  test("an untrusted path whose top-level key the answer lacks is reported (a typo marks nothing)", () => {
    const answer = { ...base, entity: { name: "n" }, hits: [], match: null };
    const fields = ["entity.name", "hits[].name", "match.slug", "entiy.name", "hit[].name", "gone"];
    expect(checkEnvelope({ ...answer, untrusted: { fields, notice: "n" } })).toEqual([
      'untrusted path "entiy.name" names "entiy", which the answer does not have',
      'untrusted path "hit[].name" names "hit", which the answer does not have',
      'untrusted path "gone" names "gone", which the answer does not have',
    ]);
  });

  test("citations keep their core keys and may carry the app's", () => {
    const good = { ...cite("a", "1", "2026-01-01"), display: "[a](u), Jan 1" };
    expect(checkEnvelope({ ...base, citations: [good] })).toEqual([]);
    expect(checkEnvelope({ ...base, citations: [{ ...good, ingestedAt: null }] })).toEqual([
      "citations[0].ingestedAt is not a string",
    ]);
  });

  test("coverage must be present; null means not applicable", () => {
    const { coverage: _, ...noCoverage } = base;
    expect(checkEnvelope(noCoverage)).toEqual(["coverage is missing (null when not applicable)"]);
    expect(checkEnvelope({ ...base, coverage: { queryEmbedded: null, total: 3 } })).toEqual([]);
    expect(checkEnvelope({ ...base, coverage: { x: "y" } })).toEqual([
      "coverage holds a value that is not a number, boolean or null",
    ]);
  });

  test("the untrusted tier checks only untrusted and app", () => {
    const u = { untrusted: { fields: ["x"], notice: "n" }, x: "text" };
    expect(checkEnvelope(u, { tier: "untrusted" })).toEqual([]);
    expect(checkEnvelope(u)).toContain("citations is not an array");
  });

  test("each envelope field reports its own malformation", () => {
    type Nest = string | { d: Nest };
    let deep: Nest = "leaf";
    // Ingested attrs can nest deep: still text to read.
    for (let i = 0; i < 20; i++) deep = { d: deep };
    expect(
      checkEnvelope({
        deep,
        citations: ["x"],
        coverage: [],
        truncated: { body: "yes" },
        untrusted: { fields: ["deep"], notice: " " },
        app: [],
      }),
    ).toEqual([
      "untrusted.notice is empty",
      "app is not an object",
      "citations[0] is not an object",
      "coverage is not an object or null",
      "truncated holds a non-boolean",
    ]);
    expect(checkEnvelope({ ...base, untrusted: { fields: [1], notice: "n" } })).toEqual([
      "untrusted.fields is not a list of paths",
    ]);
    expect(checkEnvelope({ ...base, untrusted: null })).toEqual(["untrusted is missing"]);
  });

  test("checks the answer as the client reads it", () => {
    // An undefined field never reaches the wire: a path naming it names nothing (answer null instead).
    expect(
      checkEnvelope({ ...base, x: undefined, untrusted: { fields: ["x"], notice: "n" } }),
    ).toEqual(['untrusted path "x" names "x", which the answer does not have']);
    expect(checkEnvelope({ ...base, x: null, untrusted: { fields: ["x"], notice: "n" } })).toEqual(
      [],
    );
    expect(checkEnvelope({ ...base, n: 1n })).toEqual(["the answer is not a JSON object"]);
    expect(checkEnvelope([])).toEqual(["the answer is not a JSON object"]);
  });

  test("an exempted field keeps its legacy form", () => {
    const legacy = { ...base, truncated: true };
    expect(checkEnvelope(legacy)).toEqual(["truncated is not an object"]);
    expect(
      checkEnvelope(legacy, { exemptions: { truncated: "boolean until the contract step" } }),
    ).toEqual([]);
  });
});
