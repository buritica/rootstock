import { expect, test } from "bun:test";
import { findQuote } from "./index.ts";

test("findQuote finds a quote whatever its spacing and case, at its offset in the text", () => {
  const text = "First line.\n  Mulching   keeps the soil cool.";
  expect(findQuote(text, "mulching keeps THE soil")).toBe(text.indexOf("Mulching"));
  expect(findQuote(text, "First line. Mulching")).toBe(0);
  expect(findQuote(text, "pruning")).toBe(-1);
  expect(findQuote(text, "   ")).toBe(-1);
});

test("findQuote keeps its offset past a character that lowercases to two", () => {
  expect(findQuote("İİİ mulching", "mulching")).toBe(4);
});
