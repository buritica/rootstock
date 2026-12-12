import { describe, expect, test } from "bun:test";
import { checkCitations, checkExtension, runConformance, type ToolAnswer } from "./conformance.ts";
import { emptyEnvelope } from "./envelope.ts";

const citation = {
  entityId: "e1",
  surface: "notes",
  nativeId: "n1",
  url: null,
  snapshotAsOf: null,
  ingestedAt: "2026-01-01T00:00:00.000Z",
};
const answer = {
  hits: [{ entityId: "e1", name: "One" }],
  ...emptyEnvelope(),
  citations: [citation],
  untrusted: { fields: ["hits[].name"], notice: "n" },
};
const wire = (a: object, sc: object = a): ToolAnswer => ({
  content: [{ type: "text", text: JSON.stringify(a) }],
  structuredContent: sc,
});

describe("checkCitations", () => {
  test("a cited entity must be named by the answer, once", () => {
    expect(checkCitations(answer, { idPaths: ["hits[].entityId"] })).toEqual([]);
    expect(
      checkCitations(
        { ...answer, citations: [citation, citation, { ...citation, entityId: "e9" }] },
        { idPaths: ["hits[].entityId"] },
      ),
    ).toEqual([
      'citation ["e1","notes","n1"] repeats',
      "citation for e9 names an entity the answer does not",
    ]);
  });

  test("inline sources stand in for citations only where they exist", () => {
    const inline = { ...answer, citations: [], hits: [{ entityId: "e1", provenance: [{}] }] };
    expect(
      checkCitations(inline, {
        idPaths: ["hits[].entityId"],
        inlinePaths: ["hits[].provenance[]"],
      }),
    ).toEqual([]);
    expect(
      checkCitations(
        { ...inline, hits: [{ entityId: "e1" }] },
        { idPaths: ["hits[].entityId"], inlinePaths: ["hits[].provenance[]"] },
      ),
    ).toEqual(["no citations and no inline sources"]);
  });
});

describe("checkExtension", () => {
  test("only app may differ", () => {
    expect(checkExtension(answer, { ...answer, app: { extra: 1 } })).toEqual([]);
    expect(checkExtension(answer, { ...answer, hits: [] })).toEqual([
      "hits differs from the core answer",
    ]);
    expect(checkExtension({ n: 1n }, { n: 1n })).toEqual(["the core answer is not a JSON object"]);
    expect(checkExtension(answer, [])).toEqual(["the extended answer is not a JSON object"]);
  });
});

describe("runConformance", () => {
  test("checks the wire rules, the envelope and citations per case", async () => {
    const answers: Record<string, ToolAnswer> = {
      good: wire(answer),
      drift: wire(answer, { ...answer, hits: [] }),
      notJson: { content: [{ type: "text", text: "hello" }] },
      missing: { content: [{ type: "text", text: "x/y not found" }], isError: true },
      bare: wire({ hits: [] }),
      image: { content: [{ type: "image" }] },
      list: { content: [{ type: "text", text: "[]" }] },
      guided: wire({ ...answer, guidance: "Read the top hit next." }),
      rambling: wire({ ...answer, guidance: "x".repeat(301) }),
      typo: wire({ ...answer, untrusted: { fields: ["hit[].name"], notice: "n" } }),
    };
    const call = async (tool: string) => answers[tool] ?? { isError: true };
    expect(
      await runConformance(call, [
        { tool: "good", args: {}, citations: { idPaths: ["hits[].entityId"] } },
        { tool: "drift", args: {} },
        { tool: "notJson", args: {} },
        { tool: "missing", args: {}, expectError: true },
        { tool: "good", args: {}, expectError: true },
        { tool: "bare", args: {}, check: { tier: "untrusted" } },
        { tool: "image", args: {} },
        { tool: "list", args: {} },
        { tool: "absent", args: {} },
        { tool: "typo", args: {} },
        { tool: "guided", args: {} },
        { tool: "rambling", args: {} },
      ]),
    ).toEqual([
      "drift: structuredContent differs from content[0]",
      "notJson: content[0] is not JSON",
      "good: expected isError",
      "bare: untrusted is missing",
      "image: content[0] is not text",
      "list: content[0] is not a JSON object",
      "absent: answered isError",
      'typo: untrusted path "hit[].name" names "hit", which the answer does not have',
      "rambling: guidance is 301 bytes, more than 300",
    ]);
  });
});
