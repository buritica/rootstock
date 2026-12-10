/**
 * The target's `chunk_embeddings` as an embed slice table (W4 Stage E §11.0):
 * one row per chunk per model, stamped with the hash of the chunk text it
 * embedded, guarded against the chunk's current hash.
 */
import type { VectorTableInput } from "../embed/index.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";

/** The embed slice entry for the graph's `chunk_embeddings`, with the app's ceiling. */
export function defaultEmbedTable(
  spec: GraphSpec,
  ceiling: { cap: number; overrideFlag?: string },
): VectorTableInput {
  const s = graphSpec(spec);
  return {
    table: { schema: s.schema, name: "chunk_embeddings" },
    key: ["entity_id", "idx"],
    modelMatch: "join",
    stamps: { model: "model", hash: "embedded_hash" },
    columns: { dims: "int" },
    conflict: ["entity_id", "idx", "model"],
    // As embedChunks does: a rewritten vector's created_at is when it was made.
    refreshOnWrite: ["created_at"],
    vector: { column: "embedding", type: "halfvec", dims: s.dims },
    source: {
      from: `${table(s, "chunks")} c JOIN ${table(s, "entities")} e ON e.id = c.entity_id`,
      alias: "c",
      key: ["c.entity_id", "c.idx"],
      keyTypes: ["uuid", "int"],
      live: "e.archived_at IS NULL",
    },
    expectedHash: "c.chunk_hash",
    ceiling: { ...ceiling },
  };
}
