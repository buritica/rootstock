import { describe, expect, test } from "bun:test";
import type { EmbedInput, VectorTableInput } from "../embed/index.ts";
import { defineRootstockConfig } from "./compose.ts";
import type { RootstockConfigInput } from "./define.ts";
import { printRootstockConfig } from "./print.ts";

// W4 Stage E §1: the embed slice in a config and its print.

const BASE: RootstockConfigInput = {
  client: {
    profiles: {
      app: {
        max: 1,
        maxCeiling: 1,
        idleTimeoutSeconds: "driver-default",
        maxLifetimeSeconds: "never",
        connectTimeoutSeconds: "driver-default",
        prepare: "driver-default",
        keepAliveSeconds: "driver-default",
        statementTimeoutMs: 0,
        readOnly: false,
      },
    },
  },
  migrate: { schema: "app_rs" },
  concurrency: { widths: { fetch: { default: 1, max: 1 } } },
};

const EMBED: EmbedInput = {
  model: "model-a",
  chunking: "cut-v2",
  tables: {
    docs: {
      table: { name: "doc_parts" },
      key: ["doc_id"],
      modelMatch: "join",
      stamps: { model: "model", hash: "hash", chunking: "chunking" },
      set: {
        index: "part",
        parts: "parts",
        columns: { char_start: "int" },
        deleteAllModels: true,
        atomic: false,
      },
      chunkingScope: "stamped",
      vector: { column: "embedding", type: "halfvec", dims: 8 },
      source: {
        from: "docs d",
        alias: "d",
        key: ["d.id"],
        keyTypes: ["uuid"],
        live: "d.archived_at IS NULL",
      },
      expectedHash: "md5(d.body)",
      ceiling: { cap: 500 },
    },
  },
};

describe("the embed slice in a config", () => {
  test('omitted: null, and printed as "absent"', () => {
    const c = defineRootstockConfig(BASE);
    expect(c.embed).toBeNull();
    expect(JSON.parse(printRootstockConfig(c)).embed).toBe("absent");
  });

  test('given: parsed with "public" as its default schema, and printed in full', () => {
    const c = defineRootstockConfig({ ...BASE, embed: EMBED });
    expect(c.embed?.tables.docs?.table).toEqual({ schema: "public", name: "doc_parts" });
    expect(c.invariants).toEqual([]);
    expect(JSON.parse(printRootstockConfig(c)).embed).toEqual({
      chunking: "cut-v2",
      model: "model-a",
      tables: {
        docs: {
          ceiling: { cap: 500, overrideFlag: null },
          chunkingScope: "stamped",
          columns: {},
          conflict: null,
          expectedHash: "md5(d.body)",
          hashFunction: null,
          key: ["doc_id"],
          modelMatch: "join",
          refreshOnWrite: [],
          set: {
            atomic: false,
            columns: { char_start: "int" },
            deleteAllModels: true,
            emptyStamp: null,
            index: "part",
            parts: "parts",
          },
          source: {
            alias: "d",
            from: "docs d",
            key: ["d.id"],
            keyTypes: ["uuid"],
            live: "d.archived_at IS NULL",
          },
          stamps: { chunking: "chunking", hash: "hash", model: "model" },
          table: { name: "doc_parts", schema: "public" },
          vector: { column: "embedding", dims: 8, type: "halfvec" },
        },
      },
    });
  });

  test("a single-row table prints its set as null", () => {
    const { set: _set, chunkingScope: _scope, ...rest } = EMBED.tables.docs as VectorTableInput;
    const single: VectorTableInput = {
      ...rest,
      stamps: { model: "model", hash: "hash" },
      conflict: ["doc_id", "model"],
    };
    const c = defineRootstockConfig({ ...BASE, embed: { ...EMBED, tables: { docs: single } } });
    const printed = JSON.parse(printRootstockConfig(c)).embed.tables.docs;
    expect(printed.set).toBeNull();
    expect(printed.conflict).toEqual(["doc_id", "model"]);
  });

  test("a refusal propagates with its code", () => {
    expect(() =>
      defineRootstockConfig({ ...BASE, embed: { ...EMBED, model: "" } as EmbedInput }),
    ).toThrow(expect.objectContaining({ code: "ERR_ROOTSTOCK_EMBED_CONFIG" }));
  });
});
