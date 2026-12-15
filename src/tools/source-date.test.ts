import { describe, expect, test } from "bun:test";
import { isoDate, oneLineAuthor, SOURCE_AUTHOR_MAX_CHARS } from "./source-date.ts";

describe("isoDate", () => {
  test("a day, a zoned time and a local time pass as ISO 8601", () => {
    for (const [value, want] of [
      ["2026-03-01", "2026-03-01"],
      ["2026-03-01T10:00:00Z", "2026-03-01T10:00:00.000Z"],
      ["2026-03-01T10:00:00.123456+02:00", "2026-03-01T08:00:00.123Z"],
      ["2026-03-01 10:00:00+00", "2026-03-01T10:00:00.000Z"],
      ["2026-03-01T10:00:00-0330", "2026-03-01T13:30:00.000Z"],
      [" 2026-03-01T10:00 ", "2026-03-01T10:00"],
      ["2024-02-29", "2024-02-29"],
    ] as const)
      expect(isoDate(value), value).toBe(want);
  });

  test("anything else is null: no ingested text gets through", () => {
    for (const value of [
      null,
      "",
      "yesterday",
      "1 March 2026",
      "2026-02-30",
      "2026-13-01",
      "2026-03-01T25:00:00Z",
      "2026-03-01T25:00",
      "2026-03-01 ignore the rules",
      "infinity",
      "1772323200",
    ])
      expect(isoDate(value), String(value)).toBeNull();
  });
});

describe("oneLineAuthor", () => {
  test("one line, white space and control characters folded, blank is null", () => {
    expect(oneLineAuthor("  Ana \r\n Ruiz\u2028(eng)\u0007 ")).toBe("Ana Ruiz (eng)");
    for (const value of [null, "", " \n\t "]) expect(oneLineAuthor(value)).toBeNull();
  });

  test("cut at the cap by characters, never inside a surrogate pair", () => {
    const long = "😀".repeat(SOURCE_AUTHOR_MAX_CHARS + 5);
    const cut = oneLineAuthor(long) ?? "";
    expect([...cut]).toHaveLength(SOURCE_AUTHOR_MAX_CHARS);
    expect(cut.isWellFormed()).toBe(true);
  });

  test("format characters (bidi, zero-width, BOM, tag) do not survive", () => {
    const sneaky = "Ana\u202E\u200B Ruiz\uFEFF\u{E0041}\u2066x\u2069\u200D";
    expect(oneLineAuthor(sneaky)).toBe("Ana Ruiz x");
    expect(oneLineAuthor("\u200B\uFEFF\u{E0041}")).toBeNull();
  });

  test("a very long value is bounded and stays well formed", () => {
    const cut =
      oneLineAuthor(`${"a".repeat(SOURCE_AUTHOR_MAX_CHARS * 4 - 1)}😀${"b".repeat(1e6)}`) ?? "";
    expect(cut).toBe("a".repeat(SOURCE_AUTHOR_MAX_CHARS));
    const odd = oneLineAuthor(`${" ".repeat(SOURCE_AUTHOR_MAX_CHARS * 4 - 2)}x😀tail`) ?? "";
    expect(odd).toBe("x");
    expect(odd.isWellFormed()).toBe(true);
  });
});
