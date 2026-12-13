/**
 * Chunkers: pure functions from a body (and, when the document has them, its
 * segments) to pieces with exact offsets. `chunks.ts` stores what they cut.
 */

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
  /**
   * The segment's own language, when it differs within a document (a
   * code-switching talk); absent, the document's. `segmentChunker` never packs
   * segments tagged differently (or one tagged and one not) into one chunk.
   * A code the spec does not declare (`und`) stores no language.
   */
  readonly lang?: string | null;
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
      s.start <= s.end &&
      (s.lang == null || typeof s.lang === "string");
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
  parts: readonly {
    readonly text: string;
    readonly start: number;
    readonly end: number;
    readonly lang?: string | null;
  }[],
  separator = " ",
): { body: string; segments: Segment[] } {
  let body = "";
  const segments: Segment[] = [];
  for (const p of parts) {
    if (body !== "") body += separator;
    const charStart = body.length;
    body += p.text;
    segments.push({
      charStart,
      charEnd: body.length,
      start: p.start,
      end: p.end,
      ...(p.lang != null ? { lang: p.lang } : {}),
    });
  }
  return { body, segments };
}

/**
 * The language of `[charStart, charEnd)` from the segments it overlaps, an
 * untagged one counting as `documentLang`: the one code they share, `null`
 * when they differ, `undefined` when none is tagged (the document's language
 * then applies).
 */
export function segmentLangOf(
  segments: readonly Segment[],
  charStart: number,
  charEnd: number,
  documentLang: string | null = null,
): string | null | undefined {
  const over = segments.filter((s) => s.charStart < charEnd && s.charEnd > charStart);
  if (over.every((s) => s.lang == null)) return undefined;
  const langs = new Set(over.map((s) => s.lang ?? documentLang));
  return langs.size === 1 ? ([...langs][0] as string) : null;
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
   * segments' unit): seconds of a recording, say. A segment that alone covers
   * more is kept whole. Omitted: no cap but `maxChars`.
   */
  readonly maxSpan?: number;
}

/** A stretch to pack: a segment, or text no segment covers (the empty range `[Infinity, -Infinity]`). */
interface Unit {
  readonly a: number;
  readonly b: number;
  readonly start: number;
  readonly end: number;
  /** A segment's tag, null for an untagged one; undefined for text no segment covers, which packs with any. */
  readonly lang: string | null | undefined;
}

/** A body as units in order: each segment, and each non-blank stretch between segments. */
function unitsOf(body: string, segments: readonly Segment[]): Unit[] {
  const units: Unit[] = [];
  let at = 0;
  const gap = (a: number, b: number) => {
    if (/\S/.test(body.slice(a, b)))
      units.push({ a, b, start: Infinity, end: -Infinity, lang: undefined });
  };
  for (const s of checkSegments(body, segments)) {
    gap(at, s.charStart);
    units.push({ a: s.charStart, b: s.charEnd, start: s.start, end: s.end, lang: s.lang ?? null });
    at = s.charEnd;
  }
  gap(at, body.length);
  return units;
}

/**
 * Cuts on segment boundaries: consecutive segments are packed into one chunk
 * until the next would make it longer than `maxChars` or cover more than
 * `maxSpan`. A segment longer than `maxChars` is split at whitespace. Body
 * text outside every segment (a heading) is kept, as a span with no position.
 * A document with no segments is cut as `paragraphChunker(maxChars)` cuts it.
 */
export function segmentChunker(o: SegmentChunkerOptions): Chunker {
  const { maxChars, maxSpan = Infinity } = o;
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error("segmentChunker: maxChars");
  if (o.maxSpan !== undefined && !(Number.isFinite(maxSpan) && maxSpan > 0))
    throw new Error("segmentChunker: maxSpan must be a positive number");
  const paragraphs = paragraphChunker(maxChars);
  return Object.freeze({
    version: `segment-v1:${maxChars}:${o.maxSpan ?? "-"}`,
    cut(body: string, segments?: readonly Segment[]): readonly ChunkPiece[] {
      if (!segments || segments.length === 0) return paragraphs.cut(body);
      const packed: Unit[] = [];
      for (const u of unitsOf(body, segments)) {
        const last = packed[packed.length - 1];
        const sameLang = last?.lang === undefined || u.lang === undefined || last.lang === u.lang;
        const joined = last && {
          a: last.a,
          b: u.b,
          start: Math.min(last.start, u.start),
          end: Math.max(last.end, u.end),
          lang: last.lang === undefined ? u.lang : last.lang,
        };
        if (
          joined &&
          sameLang &&
          joined.b - joined.a <= maxChars &&
          joined.end - joined.start <= maxSpan
        )
          packed[packed.length - 1] = joined;
        else packed.push(u);
      }
      return packed.flatMap((p) => split(body, p.a, p.b, maxChars));
    },
  });
}
