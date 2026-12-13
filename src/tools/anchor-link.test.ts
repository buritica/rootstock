import { describe, expect, test } from "bun:test";
import type { Citation, Hit } from "../graph/read.ts";
import {
  linkPassages,
  mediaFragmentLink,
  pageLink,
  perEntityTemplateLink,
  templateLink,
} from "./anchor-link.ts";

const cite = (url: string | null, entityId = "e1"): Citation => ({
  entityId,
  surface: "video",
  nativeId: "show/abc 1",
  url,
  snapshotAsOf: null,
  ingestedAt: "2026-12-13T00:00:00.000Z",
});
const a = { start: 59.5, end: 120 };

describe("anchor links", () => {
  test("media fragments, with any old fragment replaced", () => {
    expect(mediaFragmentLink(cite("https://v.example/w?v=1#x"), a)).toBe(
      "https://v.example/w?v=1#t=59.5,120",
    );
    expect(mediaFragmentLink(cite(null), a)).toBeNull();
  });
  test("pages from 1", () => {
    expect(pageLink(cite("https://d.example/f.pdf"), { start: 0, end: 0 })).toBe(
      "https://d.example/f.pdf#page=1",
    );
    expect(pageLink(cite("https://d.example/f.pdf"), { start: 3.7, end: 4 })).toBe(
      "https://d.example/f.pdf#page=3",
    );
  });
  test("templates", () => {
    expect(templateLink("{url}&t={start}s")(cite("https://v.example/w?v=1"), a)).toBe(
      "https://v.example/w?v=1&t=59s",
    );
    expect(templateLink("https://v.example/{nativeId}?t={start}-{end}")(cite(null), a)).toBe(
      "https://v.example/show%2Fabc%201?t=59-120",
    );
    expect(templateLink("{url}&t={start}s")(cite(null), a)).toBeNull();
    // Nothing in the source's URL is a pattern or a placeholder, and its fragment goes.
    expect(
      templateLink("{url}&t={start}s")(cite("https://v.example/w?a=$$b$&c={start}#x"), a),
    ).toBe("https://v.example/w?a=$$b$&c={start}&t=59s");
  });
  test("a passage no citation answers for keeps its anchor and gets no link", () => {
    const passage = { idx: 0, text: "t", charStart: 0, charEnd: 1, anchor: a };
    const hit: Hit = { entityId: "e1", kind: "k", slug: "s", name: "n", score: 1, passage };
    expect(linkPassages([hit], [cite(null)], mediaFragmentLink)).toEqual([hit]);
    expect(linkPassages([hit], [], mediaFragmentLink)).toEqual([hit]);
  });
  test("linkPassages links anchored passages from the first citation that answers", () => {
    const hits: Hit[] = [
      {
        entityId: "e1",
        kind: "k",
        slug: "s",
        name: "n",
        score: 1,
        passage: { idx: 0, text: "t", charStart: 0, charEnd: 1, anchor: a },
      },
      {
        entityId: "e1",
        kind: "k",
        slug: "s",
        name: "n",
        score: 1,
        passage: { idx: 1, text: "t", charStart: 0, charEnd: 1 },
      },
      { entityId: "e2", kind: "k", slug: "t", name: "n", score: 1 },
    ];
    const out = linkPassages(
      hits,
      [cite(null), cite("https://v.example/w?v=1")],
      templateLink("{url}&t={start}s"),
    );
    expect(out[0]?.passage?.link).toBe("https://v.example/w?v=1&t=59s");
    expect(out[1]).toBe(hits[1] as Hit);
    expect(out[2]).toBe(hits[2] as Hit);
  });
});

describe("template tokens", () => {
  test("templateLink reads the token names a source spells", () => {
    const link = templateLink("https://v.example/w?t={start_s}s&to={end_s}&x={other}", {
      start: "start_s",
      end: "end_s",
    });
    expect(link(cite(null), { start: 170.6, end: 200 })).toBe(
      "https://v.example/w?t=170s&to=200&x={other}",
    );
  });
  test("templateLink refuses a token name that is not a word", () => {
    expect(() => templateLink("{a}", { start: "a}" })).toThrow(/bad token name/);
    expect(() => templateLink("{a}", { start: "a", end: "a" })).toThrow(/must differ/);
    expect(() => templateLink("{a}", { start: "url" })).toThrow(/must differ/);
  });
  test("perEntityTemplateLink uses each entity's own template, else the fallback", () => {
    const link = perEntityTemplateLink(
      new Map([["e1", "https://a.example/x?t={start_s}"]]),
      { start: "start_s" },
      mediaFragmentLink,
    );
    expect(link(cite(null, "e1"), { start: 5, end: 9 })).toBe("https://a.example/x?t=5");
    expect(link(cite("https://b.example/y", "e2"), { start: 5, end: 9 })).toBe(
      "https://b.example/y#t=5,9",
    );
    expect(perEntityTemplateLink(new Map())(cite(null, "e3"), { start: 1, end: 2 })).toBeNull();
  });
});
