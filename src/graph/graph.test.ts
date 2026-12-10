import { describe, expect, test } from "bun:test";
import { paragraphChunker } from "./chunks.ts";
import { fuse, type Hit, truncateBody } from "./read.ts";
import { defineVocabulary } from "./vocabulary.ts";

const hit = (entityId: string, passage?: string): Hit => ({
  entityId,
  kind: "artifact",
  slug: entityId,
  name: entityId,
  score: 1,
  ...(passage ? { passage: { idx: 0, text: passage, charStart: 0, charEnd: passage.length } } : {}),
});

describe("fuse", () => {
  test("an entity matched by name in one leg keeps the best passage another leg found", () => {
    const fused = fuse(
      {
        entities: [hit("a"), hit("b")],
        passages: [hit("b", "b text"), hit("a", "a text")],
        vector: [hit("a", "a vector text")],
      },
      10,
    );
    expect(fused.map((h) => h.entityId)).toEqual(["a", "b"]);
    expect(fused[0]?.passage?.text).toBe("a vector text");
    expect(fused[1]?.passage?.text).toBe("b text");
  });

  test("an entity no leg found text for carries no passage, and the limit applies", () => {
    const fused = fuse({ entities: [hit("a"), hit("b"), hit("c")] }, 2);
    expect(fused.map((h) => h.entityId)).toEqual(["a", "b"]);
    expect(fused[0]?.passage).toBeUndefined();
  });
});

describe("paragraphChunker", () => {
  test("every piece is exactly the body's slice at its offsets", () => {
    const body = "One.\r\n\r\nTwo two.\n\n\n  Three three three.  \n\nFour 🧰 four.";
    for (const max of [1, 10, 30, 1_000]) {
      for (const p of paragraphChunker(max).cut(body)) {
        expect(body.slice(p.charStart, p.charEnd)).toBe(p.text);
      }
    }
  });

  test("packs paragraphs up to maxChars; splits an oversized one at whitespace; blank cuts to nothing", () => {
    const c = paragraphChunker(12);
    expect(c.cut("aaaa\n\nbbbb").map((p) => p.text)).toEqual(["aaaa\n\nbbbb"]);
    expect(c.cut("aaaaaaaaaaaaaaaa\n\nbb").map((p) => p.text)).toEqual([
      "aaaaaaaaaaaa",
      "aaaa\n\nbb",
    ]);
    expect(c.cut("one two three four five").map((p) => p.text)).toEqual([
      "one two",
      "three four",
      "five",
    ]);
    expect(c.cut("  \n\n \n")).toEqual([]);
    for (const p of c.cut("x".repeat(50))) expect(p.text.length).toBeLessThanOrEqual(12);
  });
});

describe("truncateBody", () => {
  test("cuts only past the limit", () => {
    expect(truncateBody("abc", 3)).toEqual({ body: "abc", cut: false });
    expect(truncateBody("abcd", 3)).toEqual({ body: "abc", cut: true });
    expect(truncateBody(null, 3)).toEqual({ body: null, cut: false });
  });

  test("counts code points, never splitting an astral character", () => {
    expect(truncateBody("🧰ab🧰cd", 3)).toEqual({ body: "🧰ab", cut: true });
    expect(truncateBody("🧰🧰", 2)).toEqual({ body: "🧰🧰", cut: false });
    expect(truncateBody("🧰🧰🧰", 2)).toEqual({ body: "🧰🧰", cut: true });
  });
});

describe("defineVocabulary", () => {
  test("refuses a redefined core term, a bad name and an empty meaning", () => {
    expect(() =>
      defineVocabulary({ kinds: [{ name: "person", meaning: "x" }], edges: [], surfaces: ["s"] }),
    ).toThrow();
    expect(() =>
      defineVocabulary({ kinds: [{ name: "Bad Kind", meaning: "x" }], edges: [], surfaces: ["s"] }),
    ).toThrow();
    expect(() =>
      defineVocabulary({ kinds: [{ name: "tool", meaning: "" }], edges: [], surfaces: ["s"] }),
    ).toThrow();
  });
});
