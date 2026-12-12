import { describe, expect, test } from "bun:test";
import { isoDate } from "./source-date.ts";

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
