/**
 * Default chunk storage (target §5): an artifact's body cut by a named,
 * versioned chunker into rows that keep their text and offsets, and vectors
 * in their own table stamped with model and the hash of what was embedded.
 * Model calls never run inside a write transaction: plan outside, write
 * guarded inside.
 */
import { pgCode, type Sql, type Transactor, type TxSql } from "../db/index.ts";
import { sha256Hex } from "../hash/index.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";

export interface ChunkPiece {
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
}

/**
 * A span of a document's body (`[charStart, charEnd)`, UTF-16 offsets) and
 * where it sits in the source, in the app's own unit: seconds into a
 * recording, a page number. A transcript's timed lines, a PDF's pages.
 */
export interface Segment {
  readonly charStart: number;
  readonly charEnd: number;
  readonly start: number;
  readonly end: number;
}

/** The range of positions a chunk covers: its segments' first start to last end. */
export interface Anchor {
  readonly start: number;
  readonly end: number;
}

export interface Chunker {
  /** Stamped on every row; a change makes every set cut by the old one stale. */
  readonly version: string;
  /** `segments`, when the document has them, are checked and sorted by `charStart`. */
  cut(body: string, segments?: readonly Segment[]): readonly ChunkPiece[];
}

/** What a document's chunk set is cut from, beyond its body. */
export interface ChunkExtras {
  /** Where spans of the body sit in the source. Needs no schema option; storing anchors does. */
  readonly segments?: readonly Segment[];
  /** One of the spec's language codes; needs `chunks.language`. */
  readonly lang?: string | null;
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
 * Checks segments against a body and sorts them by `charStart`: integer
 * offsets inside the body, `charStart <= charEnd`, finite positions with
 * `start <= end`, no two spans overlapping. Throws on the first bad one.
 */
export function checkSegments(body: string, segments: readonly Segment[]): Segment[] {
  const sorted = [...segments].sort((a, b) => a.charStart - b.charStart || a.charEnd - b.charEnd);
  let prevEnd = 0;
  for (const [i, s] of sorted.entries()) {
    const ok =
      Number.isInteger(s.charStart) &&
      Number.isInteger(s.charEnd) &&
      s.charStart >= prevEnd &&
      s.charStart <= s.charEnd &&
      s.charEnd <= body.length &&
      Number.isFinite(s.start) &&
      Number.isFinite(s.end) &&
      s.start <= s.end;
    if (!ok) throw new Error(`segments: bad or overlapping segment ${i}: ${JSON.stringify(s)}`);
    prevEnd = s.charEnd;
  }
  return sorted;
}

/**
 * A body and its segments from ordered parts, each with its position:
 * the parts' text joined by `separator` (a space by default, so the body
 * reads as prose), each part one segment. A part's own line breaks are kept.
 */
export function joinSegments(
  parts: readonly { readonly text: string; readonly start: number; readonly end: number }[],
  separator = " ",
): { body: string; segments: Segment[] } {
  let body = "";
  const segments: Segment[] = [];
  for (const p of parts) {
    if (body !== "") body += separator;
    const charStart = body.length;
    body += p.text;
    segments.push({ charStart, charEnd: body.length, start: p.start, end: p.end });
  }
  return { body, segments };
}

/** The anchor of `[charStart, charEnd)`: the segments it overlaps, or none. */
export function anchorOf(
  segments: readonly Segment[],
  charStart: number,
  charEnd: number,
): Anchor | null {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const s of segments) {
    if (!(s.charStart < charEnd && s.charEnd > charStart)) continue;
    if (s.start < start) start = s.start;
    if (s.end > end) end = s.end;
  }
  return Number.isFinite(start) ? { start, end } : null;
}

export interface SegmentChunkerOptions {
  /** Longest chunk, in characters. */
  readonly maxChars: number;
  /**
   * Longest span of positions one chunk may cover (`end - start`, in the
   * segments' unit), so a chunk of a recording is at most this many seconds.
   * Omitted: no cap but `maxChars`.
   */
  readonly maxSpan?: number;
}

/**
 * Cuts on segment boundaries: consecutive segments are packed into one chunk
 * until the next would make it longer than `maxChars` or cover more than
 * `maxSpan`. A segment longer than `maxChars` is split at whitespace. Body
 * text outside every segment (a heading) is kept, as a span with no position.
 * A document with no segments is cut as `paragraphChunker(maxChars)` cuts it.
 */
export function segmentChunker(o: SegmentChunkerOptions): Chunker {
  const { maxChars, maxSpan } = o;
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error("segmentChunker: maxChars");
  if (maxSpan !== undefined && !(Number.isFinite(maxSpan) && maxSpan > 0))
    throw new Error("segmentChunker: maxSpan must be a positive number");
  const paragraphs = paragraphChunker(maxChars);
  return Object.freeze({
    version: `segment-v1:${maxChars}:${maxSpan ?? "-"}`,
    cut(body: string, segments?: readonly Segment[]): ChunkPiece[] {
      if (!segments || segments.length === 0) return [...paragraphs.cut(body)];
      // Units to pack: each segment, and each stretch of text no segment covers.
      const units: { a: number; b: number; start?: number; end?: number }[] = [];
      let at = 0;
      const gap = (a: number, b: number) => {
        if (/\S/.test(body.slice(a, b))) units.push({ a, b });
      };
      for (const s of checkSegments(body, segments)) {
        gap(at, s.charStart);
        units.push({ a: s.charStart, b: s.charEnd, start: s.start, end: s.end });
        at = s.charEnd;
      }
      gap(at, body.length);
      const out: ChunkPiece[] = [];
      let cur: { a: number; b: number; start?: number; end?: number } | null = null;
      const flush = () => {
        if (cur) out.push(...split(body, cur.a, cur.b, maxChars));
        cur = null;
      };
      for (const u of units) {
        if (cur) {
          const c: { a: number; b: number; start?: number; end?: number } = cur;
          const start = Math.min(c.start ?? Infinity, u.start ?? Infinity);
          const end = Math.max(c.end ?? -Infinity, u.end ?? -Infinity);
          const tooLong = u.b - c.a > maxChars;
          const tooWide = maxSpan !== undefined && Number.isFinite(start) && end - start > maxSpan;
          if (!tooLong && !tooWide) {
            cur = {
              a: c.a,
              b: u.b,
              ...(Number.isFinite(start) ? { start, end } : {}),
            };
            continue;
          }
          flush();
        }
        cur = { ...u };
      }
      flush();
      return out;
    },
  });
}

/** sha256 of the body alone, or of the body with its segments and language when it has either. */
export function chunkSetHash(body: string, extras: ChunkExtras = {}): string {
  if (!extras.segments?.length && extras.lang == null) return sha256Hex(body);
  return sha256Hex(
    JSON.stringify({
      body,
      lang: extras.lang ?? null,
      segments: (extras.segments ?? []).map((s) => [s.charStart, s.charEnd, s.start, s.end]),
    }),
  );
}

/**
 * Replaces an entity's chunk set when its body, its segments, its language
 * or the chunker changed. Inside the caller's transaction (a mapping's
 * load); writes nothing when the stored set already matches. Returns
 * whether it wrote. With `chunks.anchors` on, each chunk stores the anchor
 * its segments give it (null where none overlaps it); with `chunks.language`
 * on, each chunk stores `extras.lang`. Throws on bad segments, and on a
 * language the spec does not declare or did not opt into.
 */
export async function writeChunks(
  tx: TxSql,
  input: GraphSpec,
  entityId: string,
  body: string,
  chunker: Chunker,
  extras: ChunkExtras = {},
): Promise<boolean> {
  const spec = graphSpec(input);
  const lang = extras.lang ?? null;
  if (lang !== null) {
    if (!spec.chunks?.language) throw new Error("writeChunks: lang needs chunks.language");
    if (!spec.languages.some((l) => l.code === lang))
      throw new Error(`writeChunks: unknown language "${lang}"`);
  }
  const segments = extras.segments?.length ? checkSegments(body, extras.segments) : [];
  const C = table(spec, "chunks");
  const docHash = chunkSetHash(body, { segments, lang });
  const [cur] = await tx.unsafe<{ doc_hash: string; chunking: string }>(
    `SELECT doc_hash, chunking FROM ${C} WHERE entity_id = $1 ORDER BY idx LIMIT 1`,
    [entityId],
  );
  if (cur && cur.doc_hash === docHash && cur.chunking === chunker.version) return false;
  const pieces = segments.length > 0 ? chunker.cut(body, segments) : chunker.cut(body);
  if (!cur && pieces.length === 0) return false;
  const anchors = spec.chunks?.anchors === true;
  const language = spec.chunks?.language === true;
  const cols = [...(anchors ? ["anchor_start", "anchor_end"] : []), ...(language ? ["lang"] : [])];
  const sel = [
    ...(anchors ? ["(p->>'as')::float8", "(p->>'ae')::float8"] : []),
    ...(language ? ["p->>'lang'"] : []),
  ];
  const extraCols = cols.map((c) => `, ${c}`).join("");
  const extraSel = sel.map((c) => `, ${c}`).join("");
  const extraSet = cols.map((c) => `, ${c} = EXCLUDED.${c}`).join("");
  // Upsert by position and drop the tail: a chunk whose text did not move
  // keeps its row, so its vectors survive an edit elsewhere in the body.
  await tx.unsafe(
    `INSERT INTO ${C} (entity_id, idx, chunking, text, char_start, char_end, chunk_hash, doc_hash${extraCols})
     SELECT $1, (p->>'idx')::int, $2, p->>'text', (p->>'start')::int, (p->>'end')::int, p->>'hash', $3${extraSel}
       FROM jsonb_array_elements($4::text::jsonb) AS p
     ON CONFLICT (entity_id, idx) DO UPDATE
        SET chunking = EXCLUDED.chunking, text = EXCLUDED.text, char_start = EXCLUDED.char_start,
            char_end = EXCLUDED.char_end, chunk_hash = EXCLUDED.chunk_hash, doc_hash = EXCLUDED.doc_hash${extraSet}`,
    [
      entityId,
      chunker.version,
      docHash,
      JSON.stringify(
        pieces.map((p, idx) => {
          const a = anchors ? anchorOf(segments, p.charStart, p.charEnd) : null;
          return {
            idx,
            text: p.text,
            start: p.charStart,
            end: p.charEnd,
            hash: sha256Hex(p.text),
            as: a?.start ?? null,
            ae: a?.end ?? null,
            lang,
          };
        }),
      ),
    ],
  );
  await tx.unsafe(`DELETE FROM ${C} WHERE entity_id = $1 AND idx >= $2`, [entityId, pieces.length]);
  return true;
}

/** An entity whose chunk set a re-cut pass found cut by another chunker version. */
export interface RecutEntity {
  readonly id: string;
  readonly kind: string;
  readonly slug: string;
  readonly body: string | null;
  /** The language its chunks were stored with (`chunks.language` only), else null. */
  readonly lang: string | null;
}

export interface RecutOptions {
  /** Most entities in one pass. */
  readonly limit: number;
  /**
   * What to cut an entity from: its body and extras, or null to skip it.
   * Default: the stored body and the stored language, no segments. Segments
   * are not stored, so an app whose documents have them must give this (it
   * re-reads them from its source); the default refuses an entity whose
   * chunks carry anchors rather than cut it without them.
   */
  readonly input?: (
    entity: RecutEntity,
  ) => Promise<({ readonly body: string } & ChunkExtras) | null>;
}

export interface RecutReport {
  /** Live entities found with a chunk set from another chunker version. */
  readonly candidates: number;
  readonly rewritten: number;
  /** Entities `input` answered null for: still stale. */
  readonly skipped: number;
}

/**
 * The re-cut pass: re-chunks live entities whose chunk set another chunker
 * version cut, one transaction per entity, oldest id first, at most `limit`.
 * A chunk whose text did not move keeps its row and its vectors; one whose
 * text changed gets a new hash, so the next `embedChunks` (or embed slice)
 * pass re-embeds exactly those. Run it under the app's run lock, as ingest
 * is, so a record's ingest and its re-cut do not race.
 */
export async function recutChunks(
  db: Transactor,
  input: GraphSpec,
  chunker: Chunker,
  opts: RecutOptions,
): Promise<RecutReport> {
  const spec = graphSpec(input);
  if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new Error("recutChunks: limit");
  const E = table(spec, "entities");
  const C = table(spec, "chunks");
  const lang = spec.chunks?.language ? "c.lang" : "NULL::text";
  const anchored = spec.chunks?.anchors ? "c.anchor_start IS NOT NULL" : "false";
  const stale = await db.sql.unsafe<{
    id: string;
    kind: string;
    slug: string;
    body: string | null;
    lang: string | null;
    anchored: boolean;
  }>(
    `SELECT e.id, e.kind, e.slug, e.body,
            (SELECT ${lang} FROM ${C} c WHERE c.entity_id = e.id ORDER BY c.idx LIMIT 1) AS lang,
            EXISTS (SELECT 1 FROM ${C} c WHERE c.entity_id = e.id AND ${anchored}) AS anchored
       FROM ${E} e
      WHERE e.archived_at IS NULL
        AND EXISTS (SELECT 1 FROM ${C} c WHERE c.entity_id = e.id AND c.chunking <> $1)
      ORDER BY e.id LIMIT $2`,
    [chunker.version, opts.limit],
  );
  let rewritten = 0;
  let skipped = 0;
  for (const row of stale) {
    const entity: RecutEntity = {
      id: row.id,
      kind: row.kind,
      slug: row.slug,
      body: row.body,
      lang: row.lang,
    };
    let source: ({ readonly body: string } & ChunkExtras) | null;
    if (opts.input) source = await opts.input(entity);
    else if (row.anchored)
      throw new Error(
        `recutChunks: ${row.kind}/${row.slug} has anchored chunks; give input to re-read its segments`,
      );
    else source = { body: row.body ?? "", lang: row.lang };
    if (!source) {
      skipped++;
      continue;
    }
    const { body, ...extras } = source;
    if (await db.begin((tx) => writeChunks(tx, spec, row.id, body, chunker, extras))) rewritten++;
  }
  return { candidates: stale.length, rewritten, skipped };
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
