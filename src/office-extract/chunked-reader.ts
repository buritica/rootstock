/**
 * Long scans read in page ranges. A model answer holds a bounded number of
 * output tokens and a dense page costs thousands of them, so a long scan
 * read whole overflows. `chunkedPdfReader` cuts a PDF into page ranges,
 * reads each on its own and joins the texts in page order.
 */
// Type-only: pdf-lib is an optional peer, loaded on the first read so that
// importing `office-extract` never needs it.
import type { PDFDocument } from "pdf-lib";

/** Reads a PDF (or, passed through whole, an image) into text. */
export type PageReader = (bytes: Uint8Array, mimeType?: string) => Promise<string>;

/** Pages per range when a long scan is split. */
export const CHUNK_PAGES = 10;
/** Ranges read at once. */
export const CHUNK_CONCURRENCY = 4;

const joinTexts = (texts: string[]) => texts.filter((t) => t.trim() !== "").join("\n\n");

/**
 * `read`, but a PDF over `pages` pages is read in page ranges, joined in
 * page order. A range whose answer still overflows (an error named
 * `ModelReadLimitError`, which `source/drive` exports)
 * is halved and read again, down to one page. ALL OR NOTHING: if any range
 * fails the whole document throws, because a transcript missing a middle
 * range is silent data loss. An image, or a PDF pdf-lib cannot open, goes
 * to `read` whole. `read` paces and retries its own calls (wrap its model
 * client in `source/drive`'s `pacedModelClient`): a range that still fails
 * after that fails the document.
 */
export function chunkedPdfReader(
  read: PageReader,
  pages: number = CHUNK_PAGES,
  concurrency: number = CHUNK_CONCURRENCY,
): PageReader {
  return async (pdf, mimeType) => {
    if (mimeType !== undefined && mimeType !== "application/pdf") return read(pdf, mimeType);
    const { PDFDocument: Pdf } = await import("pdf-lib");
    let source: PDFDocument;
    try {
      source = await Pdf.load(pdf, { updateMetadata: false });
    } catch {
      return read(pdf, mimeType);
    }
    const count = source.getPageCount();
    // Set when any range fails: the document is lost, so halvings stop paying for reads.
    let failed = false;
    const extract = async (indices: number[]): Promise<Uint8Array> => {
      const part = await Pdf.create();
      for (const page of await part.copyPages(source, indices)) part.addPage(page);
      return part.save();
    };
    const readRange = async (indices: number[], bytes?: Uint8Array): Promise<string> => {
      if (failed) throw new Error("pdf-chunks: another range already failed");
      try {
        return await read(bytes ?? (await extract(indices)));
      } catch (err) {
        if (!(err instanceof Error && err.name === "ModelReadLimitError") || indices.length < 2)
          throw err;
        const mid = Math.ceil(indices.length / 2);
        const first = await readRange(indices.slice(0, mid));
        const second = await readRange(indices.slice(mid));
        return joinTexts([first, second]);
      }
    };
    const all = Array.from({ length: count }, (_, i) => i);
    if (count <= pages) return readRange(all, pdf);
    const ranges: number[][] = [];
    for (let start = 0; start < count; start += pages) ranges.push(all.slice(start, start + pages));
    const texts: string[] = new Array(ranges.length).fill("");
    let next = 0;
    const worker = async () => {
      while (!failed && next < ranges.length) {
        const slot = next++;
        try {
          texts[slot] = await readRange(ranges[slot] as number[]);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    };
    // Pacing and 429 waits belong to the reader's model client, shared by
    // every range and halving: see `source/drive`'s `pacedModelClient`.
    await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, worker));
    return joinTexts(texts);
  };
}
