import { describe, expect, test } from "bun:test";
import {
  charLength,
  checkDocumentPolicy,
  documentText,
  pageOf,
  pickDocuments,
  sql,
} from "./index.ts";

const base = {
  from: sql`docs d`,
  key: sql`d.id`,
  keyType: "bigint",
  body: sql`d.body`,
  maxChars: 10,
};

describe("documentText", () => {
  test("binds the keys once each, the window and the policy; splices only the app's fragments", () => {
    const f = documentText({
      ...base,
      keys: [3, "1", 3],
      offset: 5,
      only: { firstN: 1, wholeBelowChars: 8 },
      where: sql`d.live`,
    });
    expect(f.params).toEqual(['["3","1"]', 1, 8, 6, 10]);
    expect(f.text).toContain("k.key::bigint");
    expect(f.text).toContain("AND (d.live)");
    expect(f.text).toContain("ORDER BY k.ord");
  });

  test("refuses a bad key type, offset or window", () => {
    expect(() => documentText({ ...base, keys: [], keyType: "uuid; drop" })).toThrow(/keyType/);
    expect(() => documentText({ ...base, keys: [], offset: -1 })).toThrow(/offset/);
    expect(() => documentText({ ...base, keys: [], maxChars: 0 })).toThrow(/maxChars/);
    expect(() => documentText({ ...base, keys: [], keyType: "double precision" })).not.toThrow();
  });
});

describe("pickDocuments", () => {
  const row = (key: string, text: string | null, length = text?.length ?? 0) => ({
    key,
    text,
    length,
  });

  test("keeps rows with text in rank order; whole when the text is the document", () => {
    const r = pickDocuments(
      [row("a", "short"), row("b", null, 900), row("c", "0123456789", 40), row("d", "", 0)],
      { wholeBelowChars: 8 },
    );
    expect(r).toEqual({
      cut: false,
      documents: [
        { key: "a", text: "short", length: 5, whole: true, nextOffset: null },
        { key: "c", text: "0123456789", length: 40, whole: false, nextOffset: 10 },
      ],
    });
  });

  test("stops at the first document past the budget and says so", () => {
    const r = pickDocuments([row("a", "aaaa"), row("b", "bbbbbb"), row("c", "c")], {
      wholeBelowChars: 8,
      budgetChars: 9,
    });
    expect(r.documents.map((d) => d.key)).toEqual(["a"]);
    expect(r.cut).toBe(true);
  });

  test("counts characters, not UTF-16 units", () => {
    expect(charLength("🧰ab")).toBe(3);
    const r = pickDocuments([row("a", "🧰🧰", 2)], { wholeBelowChars: 2, budgetChars: 2 });
    expect(r.documents[0]).toMatchObject({ whole: true, nextOffset: null });
  });
});

describe("pageOf", () => {
  test("the next offset until the window reaches the end", () => {
    expect(pageOf({ length: 25, text: "0123456789" }, 0)).toEqual({
      offset: 0,
      chars: 10,
      length: 25,
      nextOffset: 10,
    });
    expect(pageOf({ length: 25, text: "01234" }, 20).nextOffset).toBeNull();
    expect(pageOf({ length: 0, text: null }, 0)).toEqual({
      offset: 0,
      chars: 0,
      length: 0,
      nextOffset: null,
    });
    expect(pageOf({ length: 5, text: "" }, 99).nextOffset).toBeNull();
  });
});

describe("checkDocumentPolicy", () => {
  test("a whole document must fit the window", () => {
    expect(() => checkDocumentPolicy({ wholeBelowChars: 8_000 }, 8_000)).not.toThrow();
    expect(() => checkDocumentPolicy({ wholeBelowChars: 8_001 }, 8_000)).toThrow(/window/);
    expect(() => checkDocumentPolicy({ wholeBelowChars: 10, fullTopN: -1 }, 100)).toThrow();
    expect(() => checkDocumentPolicy({ wholeBelowChars: 10, budgetChars: 0 }, 100)).toThrow();
  });
});
