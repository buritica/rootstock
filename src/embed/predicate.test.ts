import { describe, expect, test } from "bun:test";
import { defaultEmbedTable, defineVocabulary, graphSpec } from "../graph/index.ts";
import { embedErrorCode } from "./errors.ts";
import { sliceInput } from "./fixtures.test-support.ts";
import { type StaleSql, stalePredicate } from "./predicate.ts";
import { embedSlice } from "./slice.ts";

// §13: the rendered predicate for five synthetic shapes mirroring §11, pinned.

const input = sliceInput("app");
input.tables.graph = defaultEmbedTable(
  graphSpec({
    schema: "app",
    vocabulary: defineVocabulary({ kinds: [], surfaces: ["notes"] }),
    languages: [{ code: "en", config: "english" }],
    dims: 4,
  }),
  { cap: 10 },
);
const slice = embedSlice(input, { schema: "app" });

/** `where` is the OR of the reasons, each parenthesised, in reason order. */
function expectShape(p: StaleSql, join: string, reasons: Record<string, string>) {
  expect(p.join).toBe(join);
  expect(p.reasons).toEqual(reasons);
  expect(Object.keys(p.reasons)).toEqual(Object.keys(reasons));
  expect(p.where).toBe(
    `(${Object.values(reasons)
      .map((r) => `(${r})`)
      .join(" OR ")})`,
  );
}

describe("stalePredicate", () => {
  test("single row, modelMatch join, expected hash", () => {
    const E = `("app".doc_hash(d.body))`;
    expectShape(
      stalePredicate(slice, "vectors"),
      `LEFT JOIN "app"."doc_vectors" "v" ON "v"."doc_id" = (d.id) AND "v"."model" = 'model-a'`,
      {
        missing: `"v"."doc_id" IS NULL`,
        hashDrift: `${E} IS NOT NULL AND (("v"."doc_id" IS NOT NULL AND "v"."hash" IS DISTINCT FROM ${E}))`,
        unstamped: `"v"."doc_id" IS NOT NULL AND "v"."hash" IS NULL`,
      },
    );
  });

  test("single row, modelMatch reason, no expected hash (an exists-guarded table)", () => {
    expectShape(
      stalePredicate(slice, "rows"),
      `LEFT JOIN "app"."doc_rows" "v" ON "v"."doc_n" = (d.n)`,
      {
        missing: `"v"."doc_n" IS NULL`,
        modelDrift: `"v"."doc_n" IS NOT NULL AND "v"."model" IS DISTINCT FROM 'model-a'`,
        unstamped: `"v"."doc_n" IS NOT NULL AND "v"."hash" IS NULL`,
      },
    );
  });

  test("set with parts, stamped chunking, two autocommits", () => {
    const E = `("app".doc_hash(d.body))`;
    expectShape(
      stalePredicate(slice, "parts"),
      `LEFT JOIN "app"."doc_parts" "v" ON "v"."doc_id" = (d.id) AND "v"."model" = 'model-a' AND "v"."part" = 0`,
      {
        missing: `"v"."doc_id" IS NULL`,
        hashDrift: `${E} IS NOT NULL AND (("v"."doc_id" IS NOT NULL AND "v"."hash" IS DISTINCT FROM ${E}))`,
        chunkingDrift: `"v"."chunking" IS NOT NULL AND "v"."chunking" <> 'cut-v2'`,
        incomplete: `"v"."doc_id" IS NOT NULL AND "v"."parts" <> (SELECT count(*) FROM "app"."doc_parts" "w" WHERE "w"."doc_id" = "v"."doc_id" AND "w"."model" = "v"."model" AND "w"."hash" IS NOT DISTINCT FROM "v"."hash")`,
        unstamped: `"v"."doc_id" IS NOT NULL AND "v"."hash" IS NULL`,
      },
    );
  });

  test("set without parts, an empty-set stamp, multi-row chunking, atomic", () => {
    const E = `("app".plain_hash(d.body))`;
    const X = `(d.attrs->>'emptyHash')`;
    const same = `"w"."doc_id" = "v"."doc_id" AND "w"."model" = "v"."model"`;
    expectShape(
      stalePredicate(slice, "chunks"),
      `LEFT JOIN "app"."doc_chunks" "v" ON "v"."doc_id" = (d.id) AND "v"."model" = 'model-a' AND "v"."idx" = 0`,
      {
        missing: `"v"."doc_id" IS NULL AND ${X} IS NULL`,
        hashDrift: `${E} IS NOT NULL AND (("v"."doc_id" IS NOT NULL AND "v"."hash" IS DISTINCT FROM ${E}) OR ("v"."doc_id" IS NULL AND ${X} IS NOT NULL AND ${X} IS DISTINCT FROM ${E}))`,
        chunkingDrift: `"v"."chunking" IS NOT NULL AND "v"."chunking" <> 'cut-v2' AND (SELECT count(*) FROM "app"."doc_chunks" "w" WHERE ${same}) > 1`,
        incomplete: `"v"."doc_id" IS NOT NULL AND (SELECT count(*) <> max("w"."idx") + 1 OR count(DISTINCT "w"."hash") + count(*) FILTER (WHERE "w"."hash" IS NULL) > 1 FROM "app"."doc_chunks" "w" WHERE ${same})`,
        unstamped: `"v"."doc_id" IS NOT NULL AND "v"."hash" IS NULL`,
      },
    );
  });

  test("the target's default table: a two-column key over a join", () => {
    expectShape(
      stalePredicate(slice, "graph"),
      `LEFT JOIN "app"."chunk_embeddings" "v" ON "v"."entity_id" = (c.entity_id) AND "v"."idx" = (c.idx) AND "v"."model" = 'model-a'`,
      {
        missing: `"v"."entity_id" IS NULL`,
        hashDrift: `(c.chunk_hash) IS NOT NULL AND (("v"."entity_id" IS NOT NULL AND "v"."embedded_hash" IS DISTINCT FROM (c.chunk_hash)))`,
        unstamped: `"v"."entity_id" IS NOT NULL AND "v"."embedded_hash" IS NULL`,
      },
    );
    expect(input.tables.graph?.source.from).toBe(
      `"app"."chunks" c JOIN "app"."entities" e ON e.id = c.entity_id`,
    );
  });

  test('hash: "none" drops hashDrift; "expression" needs an expected hash', () => {
    expect(Object.keys(stalePredicate(slice, "vectors", { hash: "none" }).reasons)).toEqual([
      "missing",
      "unstamped",
    ]);
    const refused = (() => {
      try {
        stalePredicate(slice, "rows", { hash: "expression" });
      } catch (err) {
        return err as Error & { detail?: string };
      }
      throw new Error("expected a refusal");
    })();
    expect(embedErrorCode(refused)).toBe("ERR_ROOTSTOCK_EMBED_INPUT");
    expect(refused.detail).toBe(
      'stalePredicate(rows): opts.hash must be "none" on a table without an expectedHash — got "expression"',
    );
    expect(() => stalePredicate(slice, "nope")).toThrow(
      'rootstock embed: stalePredicate(nope): name must be a table the embed slice declares (vectors, rows, parts, chunks, graph) — got "nope"',
    );
    expect(() => stalePredicate({} as never, "rows")).toThrow(
      "stalePredicate: expected a EmbedSlice built by embedSlice()",
    );
  });
});
