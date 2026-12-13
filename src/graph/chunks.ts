/**
 * Default chunk storage (target §5): an artifact's body cut by a named,
 * versioned chunker into rows that keep their text and offsets, and vectors
 * in their own table stamped with model and the hash of what was embedded.
 * Model calls never run inside a write transaction: plan outside, write
 * guarded inside.
 */
import { pgCode, type Sql, type Transactor, type TxSql } from "../db/index.ts";
import { sha256Hex } from "../hash/index.ts";
import { anchorOf, type Chunker, checkSegments, type Segment, segmentLangOf } from "./chunkers.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";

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

/** sha256 of the body alone, or of the body with its segments and language when it has either. */
export function chunkSetHash(body: string, extras: ChunkExtras = {}): string {
  if (!extras.segments?.length && extras.lang == null) return sha256Hex(body);
  return sha256Hex(
    JSON.stringify({
      body,
      lang: extras.lang ?? null,
      segments: (extras.segments ?? []).map((s) =>
        s.lang != null
          ? [s.charStart, s.charEnd, s.start, s.end, s.lang]
          : [s.charStart, s.charEnd, s.start, s.end],
      ),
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
  const declared = new Set(spec.languages.map((l) => l.code));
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
          const own = language ? segmentLangOf(segments, p.charStart, p.charEnd, lang) : undefined;
          // A segment's code the spec does not declare (`und`) stores no language.
          const chunkLang =
            own === undefined ? lang : own !== null && declared.has(own) ? own : null;
          return {
            idx,
            text: p.text,
            start: p.charStart,
            end: p.charEnd,
            hash: sha256Hex(p.text),
            as: a?.start ?? null,
            ae: a?.end ?? null,
            lang: chunkLang,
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
  /** Its first chunk's language (`chunks.language` only), else null. With segment languages that may not be the document's. */
  readonly lang: string | null;
}

export interface RecutOptions {
  /** Most entities in one pass. */
  readonly limit: number;
  /** Only entities whose id sorts after this one: the last pass's `last`, to go on past skipped ones. */
  readonly after?: string;
  /**
   * What to cut an entity from: its body and extras, or null to skip it.
   * Default: the stored body and the stored language, no segments, refusing
   * (it throws) an entity whose chunk set was cut from anything else, by its
   * `doc_hash`. Segments are not stored, so an app whose documents have them
   * must give this (it re-reads them from its source), as must one that
   * chunks a text other than the entity's body.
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
  /** The last candidate's id, or null when there was none: the next pass's `after`. */
  readonly last: string | null;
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
  const stale = await db.sql.unsafe<{
    id: string;
    kind: string;
    slug: string;
    body: string | null;
    lang: string | null;
    doc_hash: string;
  }>(
    `SELECT e.id, e.kind, e.slug, e.body,
            (SELECT ${lang} FROM ${C} c WHERE c.entity_id = e.id ORDER BY c.idx LIMIT 1) AS lang,
            (SELECT c.doc_hash FROM ${C} c WHERE c.entity_id = e.id ORDER BY c.idx LIMIT 1) AS doc_hash
       FROM ${E} e
      WHERE e.archived_at IS NULL
        AND EXISTS (SELECT 1 FROM ${C} c WHERE c.entity_id = e.id AND c.chunking <> $1)
        AND ($3::uuid IS NULL OR e.id > $3::uuid)
      ORDER BY e.id LIMIT $2`,
    [chunker.version, opts.limit, opts.after ?? null],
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
    else if (row.body !== null && chunkSetHash(row.body, { lang: row.lang }) === row.doc_hash)
      source = { body: row.body, lang: row.lang };
    else
      throw new Error(
        `recutChunks: ${row.kind}/${row.slug} was not cut from its stored body alone; give input to re-read its body and segments`,
      );
    if (!source) {
      skipped++;
      continue;
    }
    const { body, ...extras } = source;
    if (await db.begin((tx) => writeChunks(tx, spec, row.id, body, chunker, extras))) rewritten++;
  }
  return { candidates: stale.length, rewritten, skipped, last: stale.at(-1)?.id ?? null };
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
