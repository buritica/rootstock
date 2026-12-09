/**
 * Default chunk storage (target §5): an artifact's body cut by a named,
 * versioned chunker into rows that keep their text and offsets, and vectors
 * in their own table stamped with model and the hash of what was embedded.
 * Model calls never run inside a write transaction: plan outside, write
 * guarded inside.
 */
import { pgCode, type Sql, type TxSql } from "../db/index.ts";
import { sha256Hex } from "../hash/index.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";

export interface ChunkPiece {
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
}

export interface Chunker {
  /** Stamped on every row; a change makes every set cut by the old one stale. */
  readonly version: string;
  cut(body: string): readonly ChunkPiece[];
}

export interface Embedder {
  readonly model: string;
  readonly dims: number;
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
}

/**
 * Cuts `body[start, end)` into pieces of at most `max` characters, breaking at
 * the last whitespace inside each window (or hard at `max` when there is
 * none), trimmed, offsets exact.
 */
function split(body: string, start: number, end: number, max: number): ChunkPiece[] {
  const out: ChunkPiece[] = [];
  let a = start;
  while (a < end) {
    while (a < end && /\s/.test(body.charAt(a))) a++;
    if (a >= end) break;
    let b = Math.min(a + max, end);
    if (b < end) {
      const ws = body.slice(a, b + 1).search(/\s\S*$/);
      if (ws > 0) b = a + ws;
    }
    let e = b;
    while (e > a && /\s/.test(body.charAt(e - 1))) e--;
    out.push({ text: body.slice(a, e), charStart: a, charEnd: e });
    a = b;
  }
  return out;
}

/**
 * Paragraph chunker: blank-line blocks packed greedily up to `maxChars`; a
 * longer block is split at whitespace, so no piece exceeds `maxChars` (an
 * embedder never gets a text it must refuse). Offsets are UTF-16,
 * `[start, end)`.
 */
export function paragraphChunker(maxChars: number): Chunker {
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error("paragraphChunker: maxChars");
  return Object.freeze({
    version: `paragraph-v2:${maxChars}`,
    cut(body: string): ChunkPiece[] {
      const blocks: ChunkPiece[] = [];
      const re = /[^\n]+(?:\n(?!\s*\n)[^\n]*)*/g;
      for (const m of body.matchAll(re)) {
        const text = m[0].trim();
        if (text === "") continue;
        const start = (m.index ?? 0) + m[0].indexOf(text);
        blocks.push(...split(body, start, start + text.length, maxChars));
      }
      const out: ChunkPiece[] = [];
      for (const b of blocks) {
        const last = out[out.length - 1];
        if (last && b.charEnd - last.charStart <= maxChars) {
          out[out.length - 1] = {
            text: body.slice(last.charStart, b.charEnd),
            charStart: last.charStart,
            charEnd: b.charEnd,
          };
        } else {
          out.push(b);
        }
      }
      return out;
    },
  });
}

/**
 * Replaces an entity's chunk set when its body or the chunker changed.
 * Inside the caller's transaction (a mapping's load); writes nothing when
 * the stored set already matches. Returns whether it wrote.
 */
export async function writeChunks(
  tx: TxSql,
  input: GraphSpec,
  entityId: string,
  body: string,
  chunker: Chunker,
): Promise<boolean> {
  const spec = graphSpec(input);
  const C = table(spec, "chunks");
  const docHash = sha256Hex(body);
  const [cur] = await tx.unsafe<{ doc_hash: string; chunking: string }>(
    `SELECT doc_hash, chunking FROM ${C} WHERE entity_id = $1 ORDER BY idx LIMIT 1`,
    [entityId],
  );
  if (cur && cur.doc_hash === docHash && cur.chunking === chunker.version) return false;
  const pieces = chunker.cut(body);
  if (!cur && pieces.length === 0) return false;
  // Upsert by position and drop the tail: a chunk whose text did not move
  // keeps its row, so its vectors survive an edit elsewhere in the body.
  await tx.unsafe(
    `INSERT INTO ${C} (entity_id, idx, chunking, text, char_start, char_end, chunk_hash, doc_hash)
     SELECT $1, (p->>'idx')::int, $2, p->>'text', (p->>'start')::int, (p->>'end')::int, p->>'hash', $3
       FROM jsonb_array_elements($4::text::jsonb) AS p
     ON CONFLICT (entity_id, idx) DO UPDATE
        SET chunking = EXCLUDED.chunking, text = EXCLUDED.text, char_start = EXCLUDED.char_start,
            char_end = EXCLUDED.char_end, chunk_hash = EXCLUDED.chunk_hash, doc_hash = EXCLUDED.doc_hash`,
    [
      entityId,
      chunker.version,
      docHash,
      JSON.stringify(
        pieces.map((p, idx) => ({
          idx,
          text: p.text,
          start: p.charStart,
          end: p.charEnd,
          hash: sha256Hex(p.text),
        })),
      ),
    ],
  );
  await tx.unsafe(`DELETE FROM ${C} WHERE entity_id = $1 AND idx >= $2`, [entityId, pieces.length]);
  return true;
}

export interface EmbedReport {
  readonly candidates: number;
  readonly written: number;
  /** Rows whose chunk changed between the read and the write: left for the next pass. */
  readonly guardRejected: number;
  /**
   * Vectors the embedder answered with the wrong width or a non-finite
   * value: not written, counted, and the rest of the pass goes on. A steady
   * non-zero count is an embedder problem to alert on.
   */
  readonly badVectors: number;
}

/**
 * Embeds chunks of active entities with no vector for `embedder.model`, or
 * whose vector was made from other text. The model call runs outside any
 * transaction; each write lands only if the chunk still hashes to what was
 * embedded (a chunk rewritten or removed meanwhile is a guard rejection).
 */
export async function embedChunks(
  sql: Sql,
  input: GraphSpec,
  embedder: Embedder,
  opts: { readonly limit: number },
): Promise<EmbedReport> {
  const spec = graphSpec(input);
  if (embedder.dims !== spec.dims) {
    throw new Error(
      `embedChunks: embedder makes ${embedder.dims} dims, the table holds ${spec.dims}`,
    );
  }
  const C = table(spec, "chunks");
  const V = table(spec, "chunk_embeddings");
  const due = await sql.unsafe<{
    entity_id: string;
    idx: number;
    text: string;
    chunk_hash: string;
  }>(
    `SELECT c.entity_id, c.idx, c.text, c.chunk_hash FROM ${C} c
       JOIN ${table(spec, "entities")} e ON e.id = c.entity_id AND e.archived_at IS NULL
       LEFT JOIN ${V} v ON v.entity_id = c.entity_id AND v.idx = c.idx AND v.model = $1
      WHERE v.entity_id IS NULL OR v.embedded_hash <> c.chunk_hash
      ORDER BY c.entity_id, c.idx LIMIT $2`,
    [embedder.model, opts.limit],
  );
  if (due.length === 0) return { candidates: 0, written: 0, guardRejected: 0, badVectors: 0 };
  const vectors = await embedder.embed(due.map((d) => d.text));
  if (vectors.length !== due.length)
    throw new Error("embedChunks: embedder returned a different count");
  let written = 0;
  let badVectors = 0;
  for (const [i, d] of due.entries()) {
    const vec = vectors[i] as readonly number[];
    if (vec.length !== spec.dims || !vec.every(Number.isFinite)) {
      badVectors++;
      continue;
    }
    let rows: readonly unknown[];
    try {
      rows = await sql.unsafe(
        `INSERT INTO ${V} (entity_id, idx, model, dims, embedding, embedded_hash)
       SELECT c.entity_id, c.idx, $3, $4, $5::halfvec, c.chunk_hash FROM ${C} c
        WHERE c.entity_id = $1 AND c.idx = $2 AND c.chunk_hash = $6
       ON CONFLICT (entity_id, idx, model)
       DO UPDATE SET embedding = EXCLUDED.embedding, embedded_hash = EXCLUDED.embedded_hash, created_at = now()
       RETURNING 1 AS ok`,
        [d.entity_id, d.idx, embedder.model, spec.dims, `[${vec.join(",")}]`, d.chunk_hash],
      );
    } catch (err) {
      // 23503: the chunk row was deleted by a concurrent rechunk after this
      // statement's snapshot; the guard's answer, not a failure.
      if (pgCode(err) === "23503") continue;
      throw err;
    }
    if (rows.length > 0) written++;
  }
  return {
    candidates: due.length,
    written,
    guardRejected: due.length - written - badVectors,
    badVectors,
  };
}
