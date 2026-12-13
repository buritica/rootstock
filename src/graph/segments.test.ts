import { describe, expect, test } from "bun:test";
import type { TxSql } from "../db/index.ts";
import {
  anchorOf,
  checkSegments,
  joinSegments,
  paragraphChunker,
  type Segment,
  segmentChunker,
  segmentLangOf,
} from "./chunkers.ts";
import { chunkSetHash, writeChunks } from "./chunks.ts";
import { graphSchemaSql, graphSpec } from "./schema.ts";
import { defineVocabulary } from "./vocabulary.ts";

const parts = [
  { text: "Alpha one.", start: 0, end: 10 },
  { text: "Beta two.", start: 10, end: 25 },
  { text: "Gamma three.", start: 25, end: 70 },
  { text: "Delta four.", start: 70, end: 80 },
];

describe("joinSegments", () => {
  test("joins parts into one body, each part one segment", () => {
    const { body, segments } = joinSegments(parts);
    expect(body).toBe("Alpha one. Beta two. Gamma three. Delta four.");
    for (const [i, s] of segments.entries())
      expect(body.slice(s.charStart, s.charEnd)).toBe(parts[i]?.text as string);
    expect(joinSegments(parts, "\n\n").body).toContain("one.\n\nBeta");
  });
});

describe("checkSegments", () => {
  const body = "abcdefghij";
  test("sorts and accepts good spans", () => {
    const s = checkSegments(body, [
      { charStart: 5, charEnd: 10, start: 5, end: 9 },
      { charStart: 0, charEnd: 5, start: 0, end: 5 },
    ]);
    expect(s.map((x) => x.charStart)).toEqual([0, 5]);
  });
  test.each<[string, Segment[]]>([
    ["past the body", [{ charStart: 0, charEnd: 11, start: 0, end: 1 }]],
    [
      "overlapping",
      [
        { charStart: 0, charEnd: 5, start: 0, end: 1 },
        { charStart: 4, charEnd: 8, start: 1, end: 2 },
      ],
    ],
    ["end before start", [{ charStart: 0, charEnd: 5, start: 3, end: 1 }]],
    ["non-finite", [{ charStart: 0, charEnd: 5, start: Number.NaN, end: 1 }]],
    ["fractional offset", [{ charStart: 0.5, charEnd: 5, start: 0, end: 1 }]],
  ])("refuses %s", (_name, segs) => {
    expect(() => checkSegments(body, segs)).toThrow(/segments: bad or overlapping/);
  });
});

describe("anchorOf", () => {
  const { segments } = joinSegments(parts);
  test("spans the segments a range overlaps", () => {
    expect(anchorOf(segments, 0, 5)).toEqual({ start: 0, end: 10 });
    expect(anchorOf(segments, 5, 25)).toEqual({ start: 0, end: 70 });
  });
  test("is null outside every segment", () => {
    expect(anchorOf(segments, 10, 11)).toBeNull();
  });
});

describe("segmentChunker", () => {
  const { body, segments } = joinSegments(parts);
  test("packs whole segments up to maxChars", () => {
    const pieces = segmentChunker({ maxChars: 22 }).cut(body, segments);
    expect(pieces.map((p) => p.text)).toEqual([
      "Alpha one. Beta two.",
      "Gamma three.",
      "Delta four.",
    ]);
    for (const p of pieces) expect(body.slice(p.charStart, p.charEnd)).toBe(p.text);
  });
  test("starts a new chunk when the span would pass maxSpan", () => {
    const pieces = segmentChunker({ maxChars: 1000, maxSpan: 30 }).cut(body, segments);
    expect(pieces.map((p) => p.text)).toEqual([
      "Alpha one. Beta two.",
      "Gamma three.",
      "Delta four.",
    ]);
  });
  test("splits a segment longer than maxChars at whitespace", () => {
    const long = joinSegments([{ text: "word ".repeat(10).trim(), start: 0, end: 5 }]);
    const pieces = segmentChunker({ maxChars: 12 }).cut(long.body, long.segments);
    expect(pieces.every((p) => p.text.length <= 12)).toBe(true);
    expect(pieces.map((p) => p.text).join(" ")).toBe(long.body);
  });
  test("keeps text outside every segment", () => {
    const b = `Heading\n\n${body}`;
    const shifted = segments.map((s) => ({
      ...s,
      charStart: s.charStart + 9,
      charEnd: s.charEnd + 9,
    }));
    const pieces = segmentChunker({ maxChars: 1000 }).cut(b, shifted);
    expect(pieces[0]?.text.startsWith("Heading")).toBe(true);
  });
  test("cuts a document with no segments as paragraphChunker does", () => {
    const text = "One para.\n\nTwo para.";
    expect(segmentChunker({ maxChars: 12 }).cut(text)).toEqual(paragraphChunker(12).cut(text));
  });
  test("names its options in its version", () => {
    expect(segmentChunker({ maxChars: 900, maxSpan: 60 }).version).toBe("segment-v1:900:60");
    expect(segmentChunker({ maxChars: 900 }).version).toBe("segment-v1:900:-");
  });
  test("refuses bad options", () => {
    expect(() => segmentChunker({ maxChars: 0 })).toThrow();
    expect(() => segmentChunker({ maxChars: 10, maxSpan: -1 })).toThrow();
  });
});

describe("chunkSetHash", () => {
  test("is the body's hash without extras, and changes with segments or language", () => {
    const { body, segments } = joinSegments(parts);
    const plain = chunkSetHash(body);
    expect(chunkSetHash(body, { segments: [] })).toBe(plain);
    expect(chunkSetHash(body, { segments })).not.toBe(plain);
    expect(chunkSetHash(body, { lang: "es" })).not.toBe(plain);
    const moved = segments.map((s, i) => (i === 0 ? { ...s, start: 1 } : s));
    expect(chunkSetHash(body, { segments: moved })).not.toBe(chunkSetHash(body, { segments }));
  });
});

describe("graphSchemaSql chunk options", () => {
  const vocabulary = defineVocabulary({ kinds: [], surfaces: ["s"] });
  const base = {
    schema: "g",
    vocabulary,
    languages: [
      { code: "en", config: "english" },
      { code: "es", config: "spanish" },
    ],
    dims: 8,
  };
  test("without options the template has no option columns", () => {
    const sql = graphSchemaSql(base);
    expect(sql).not.toContain("anchor_start");
    expect(sql).not.toContain("lang text");
    expect(graphSchemaSql({ ...base, chunks: {} })).toBe(sql);
  });
  test("anchors and language add their columns and gate each tsvector", () => {
    const sql = graphSchemaSql({ ...base, chunks: { anchors: true, language: true } });
    expect(sql).toContain("anchor_start double precision");
    expect(sql).toContain("lang text CHECK (lang IN ('en', 'es'))");
    expect(sql).toContain(
      "tsv_es tsvector GENERATED ALWAYS AS (CASE WHEN lang IS NULL OR lang = 'es' THEN to_tsvector('spanish'::regconfig, text) END) STORED",
    );
    // Entities stay ungated.
    expect(sql).toContain(
      "tsv_es tsvector GENERATED ALWAYS AS (to_tsvector('spanish'::regconfig, coalesce(name",
    );
  });
  test("the checked spec keeps its options", () => {
    expect(graphSpec({ ...base, chunks: { anchors: true } }).chunks).toEqual({ anchors: true });
  });
});

describe("writeChunks refusals, before any query", () => {
  const vocabulary = defineVocabulary({ kinds: [], surfaces: ["s"] });
  const languages = [{ code: "en", config: "english" }];
  const tx = {
    unsafe: () => {
      throw new Error("no query expected");
    },
  } as unknown as TxSql;
  const chunker = segmentChunker({ maxChars: 100 });
  test("a language without chunks.language", async () => {
    const spec = { schema: "g", vocabulary, languages, dims: 4 };
    await expect(writeChunks(tx, spec, "id", "body", chunker, { lang: "en" })).rejects.toThrow(
      "lang needs chunks.language",
    );
  });
  test("a language the spec does not declare", async () => {
    const spec = { schema: "g", vocabulary, languages, dims: 4, chunks: { language: true } };
    await expect(writeChunks(tx, spec, "id", "body", chunker, { lang: "es" })).rejects.toThrow(
      'unknown language "es"',
    );
  });
  test("bad segments", async () => {
    const spec = { schema: "g", vocabulary, languages, dims: 4 };
    const segments = [{ charStart: 0, charEnd: 99, start: 0, end: 1 }];
    await expect(writeChunks(tx, spec, "id", "body", chunker, { segments })).rejects.toThrow(
      "segments: bad",
    );
  });
});

describe("segment languages", () => {
  const mixed = joinSegments([
    { text: "Uno dos.", start: 0, end: 5, lang: "es" },
    { text: "Tres cuatro.", start: 5, end: 9, lang: "es" },
    { text: "Cinco seis.", start: 9, end: 12, lang: "pt" },
    { text: "Siete.", start: 12, end: 14 },
  ]);
  test("segmentLangOf names the one language a range covers", () => {
    const [a, b, c, d] = mixed.segments;
    expect(segmentLangOf(mixed.segments, a?.charStart ?? 0, b?.charEnd ?? 0)).toBe("es");
    expect(segmentLangOf(mixed.segments, b?.charStart ?? 0, c?.charEnd ?? 0)).toBeNull();
    expect(segmentLangOf(mixed.segments, d?.charStart ?? 0, d?.charEnd ?? 0)).toBeUndefined();
    expect(segmentLangOf([], 0, 5)).toBeUndefined();
  });
  test("the chunker starts a new chunk where the language changes", () => {
    const pieces = segmentChunker({ maxChars: 1000 }).cut(mixed.body, mixed.segments);
    expect(pieces.map((p) => p.text)).toEqual(["Uno dos. Tres cuatro.", "Cinco seis.", "Siete."]);
  });
  test("an untagged segment is in the document's language, never its neighbour's", () => {
    const { segments } = mixed;
    const c = segments[2]?.charStart ?? 0;
    expect(segmentLangOf(segments, c, mixed.body.length)).toBeNull();
    expect(segmentLangOf(segments, c, mixed.body.length, "en")).toBeNull();
    expect(segmentLangOf(segments, c, mixed.body.length, "pt")).toBe("pt");
  });
  test("text no segment covers packs with the segment beside it, whatever its language", () => {
    const body = "Title\n\nUno dos.";
    const pieces = segmentChunker({ maxChars: 1000 }).cut(body, [
      { charStart: 7, charEnd: body.length, start: 0, end: 1, lang: "es" },
    ]);
    expect(pieces.map((p) => p.text)).toEqual([body]);
  });
  test("checkSegments refuses a language that is not text", () => {
    expect(() =>
      checkSegments("abc", [{ charStart: 0, charEnd: 3, start: 0, end: 1, lang: 7 as never }]),
    ).toThrow(/segments/);
  });
});
