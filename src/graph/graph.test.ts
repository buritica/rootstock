import { describe, expect, test } from "bun:test";
import type { Sql } from "../db/index.ts";
import { paragraphChunker } from "./chunkers.ts";
import { fuse, type Hit, readEntity } from "./read.ts";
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

describe("readEntity", () => {
  test("refuses a bad body window before it reaches the SQL", async () => {
    const spec = {
      schema: "t",
      vocabulary: defineVocabulary({ kinds: [], edges: [], surfaces: ["notes"] }),
      languages: [{ code: "en", config: "english" }],
      dims: 4,
    };
    const unsafe = () => Promise.reject(new Error("queried"));
    const read = (offset: number, maxChars: number) =>
      readEntity(
        { unsafe } as unknown as Sql,
        spec,
        { id: "x" },
        { bodyWindow: { offset, maxChars } },
      );
    for (const [offset, maxChars] of [
      [-1, 10],
      [0.5, 10],
      [0, 0],
      [0, Number.NaN],
    ] as const)
      await expect(read(offset, maxChars)).rejects.toThrow(/bad bodyWindow/);
    await expect(read(0, 10)).rejects.toThrow("queried");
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
