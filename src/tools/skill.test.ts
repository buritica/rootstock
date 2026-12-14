// The pack's own skill and the structured-output helpers for apps' tools (0.33.0).

import { describe, expect, test } from "bun:test";
import { loadServeSkills } from "../serve/skills.ts";
import { emptyEnvelope, envelopeOutputSchema, envelopeResult, packSkillFiles } from "./index.ts";

describe("packSkillFiles", () => {
  test("names only the tools registered, under the pack's prefix, and loads as a valid skill", async () => {
    const files = packSkillFiles({ prefix: "lib", tools: ["search", "read"] });
    const text = new TextDecoder().decode(await files.read("graph-research/SKILL.md"));
    expect(text).toContain("`lib_search`");
    expect(text).toContain("`lib_read`");
    expect(text).not.toContain("lib_history");
    expect(text).not.toContain("lib_neighborhood");
    const { catalog } = await loadServeSkills([files], { log: () => {} });
    expect(catalog.entries.map((e) => e.uri)).toEqual(["skill://graph-research/SKILL.md"]);
  });

  test("refuses a pack without search, a bad name and a bad prefix", () => {
    expect(() => packSkillFiles({ prefix: "lib", tools: ["read"] })).toThrow(/search/);
    expect(() => packSkillFiles({ prefix: "lib", tools: ["search"], name: "Bad Name" })).toThrow(
      /lowercase/,
    );
    expect(() => packSkillFiles({ prefix: "", tools: ["search"] })).toThrow();
  });
});

describe("envelopeResult and envelopeOutputSchema", () => {
  test("the text is the JSON of the answer and structuredContent the answer itself", () => {
    const answer = { hits: [], ...emptyEnvelope() };
    const r = envelopeResult(answer);
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual(answer);
    expect(r.structuredContent).toBe(answer);
    expect(
      envelopeOutputSchema().safeParse({ ...answer, turnBudget: { remaining: 1 } }).success,
    ).toBe(true);
  });

  test("a broken envelope throws instead of answering without structured content", () => {
    expect(() => envelopeResult({ hits: [] })).toThrow(/envelope broken/);
  });
});
