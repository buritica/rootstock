import { describe, expect, test } from "bun:test";
import { PDFDocument } from "pdf-lib";
import {
  MODEL_RATE_LIMIT_WAIT_MS,
  type ModelClient,
  pacedModelClient,
  readWithVertex,
} from "../source/drive/index.ts";
import { ModelReadLimitError as OcrOutputLimitError } from "../source/drive/read.ts";
import { chunkedPdfReader as chunkedReader } from "./chunked-reader.ts";

async function pdfOf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  return doc.save();
}

const pagesIn = async (pdf: Uint8Array) => (await PDFDocument.load(pdf)).getPageCount();

describe("chunkedPdfReader", () => {
  test("a short PDF goes to the reader untouched", async () => {
    const pdf = await pdfOf(5);
    const seen: Uint8Array[] = [];
    const text = await chunkedReader(async (p) => {
      seen.push(p);
      return "whole";
    }, 10)(pdf);
    expect(text).toBe("whole");
    expect(seen).toEqual([pdf]);
  });

  test("a long PDF is read in page ranges, joined in page order, a few at a time", async () => {
    const pdf = await pdfOf(25);
    let inFlight = 0;
    let peak = 0;
    const sizes: number[] = [];
    const text = await chunkedReader(
      async (p) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        const n = await pagesIn(p);
        sizes.push(n);
        // Later ranges answer first, so order can only come from the slot.
        await new Promise((r) => setTimeout(r, (4 - sizes.length) * 5));
        inFlight--;
        return `range of ${n}`;
      },
      10,
      2,
    )(pdf);
    expect(sizes.sort()).toEqual([10, 10, 5]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(text).toBe("range of 10\n\nrange of 10\n\nrange of 5");
  });

  test("one failed range fails the whole document", async () => {
    const pdf = await pdfOf(30);
    let calls = 0;
    await expect(
      chunkedReader(
        async () => {
          if (++calls === 2) throw new Error("range failed");
          return "ok";
        },
        10,
        1,
      )(pdf),
    ).rejects.toThrow("range failed");
  });

  test("a range failing while others are in flight rejects once, starts nothing new, leaves no unhandled rejection", async () => {
    const pdf = await pdfOf(60);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    let calls = 0;
    try {
      await expect(
        chunkedReader(
          async () => {
            const n = ++calls;
            await new Promise((r) => setTimeout(r, n * 5));
            throw new Error(`range ${n} failed`);
          },
          10,
          2,
        )(pdf),
      ).rejects.toThrow("range 1 failed");
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(calls).toBe(2);
    expect(unhandled).toEqual([]);
  });

  test("bytes pdf-lib cannot open go to the reader whole", async () => {
    const junk = new TextEncoder().encode("not a pdf");
    expect(await chunkedReader(async () => "fallback", 10)(junk)).toBe("fallback");
  });

  test("an image goes to the reader whole, with its mime type", async () => {
    const seen: (string | undefined)[] = [];
    const read = chunkedReader(async (_bytes, mime) => {
      seen.push(mime);
      return "KIND: chart\nA chart.";
    }, 10);
    expect(await read(new Uint8Array([137, 80, 78, 71]), "image/png")).toBe(
      "KIND: chart\nA chart.",
    );
    expect(seen).toEqual(["image/png"]);
  });

  test("a range that overflows the answer is halved until it fits, even a short PDF", async () => {
    const pdf = await pdfOf(6);
    const sizes: number[] = [];
    const text = await chunkedReader(async (p) => {
      const n = await pagesIn(p);
      sizes.push(n);
      if (n > 2) throw new OcrOutputLimitError("dense");
      return `p${n}`;
    }, 10)(pdf);
    // 6 -> 3+3 -> (3 -> 2+1) twice.
    expect(sizes).toEqual([6, 3, 2, 1, 3, 2, 1]);
    expect(text).toBe("p2\n\np1\n\np2\n\np1");
  });

  test("a single page that still overflows fails the document", async () => {
    const pdf = await pdfOf(3);
    await expect(
      chunkedReader(async () => {
        throw new OcrOutputLimitError("dense");
      }, 10)(pdf),
    ).rejects.toBeInstanceOf(OcrOutputLimitError);
  });

  test("once one range has failed, the others stop halving", async () => {
    const pdf = await pdfOf(20);
    let calls = 0;
    await expect(
      chunkedReader(
        async (p) => {
          const call = ++calls;
          const n = await pagesIn(p);
          // First range dies at once; the second would need many halvings.
          if (call === 1) throw new Error("boom");
          if (n > 1) {
            await new Promise((r) => setTimeout(r, 5));
            throw new OcrOutputLimitError("dense");
          }
          return "x";
        },
        10,
        2,
      )(pdf),
    ).rejects.toThrow("boom");
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBeLessThanOrEqual(3);
  });
});

describe("loading", () => {
  test("pdf-lib is never a value import, so office-extract loads without it", async () => {
    for await (const path of new Bun.Glob("*.ts").scan({ cwd: import.meta.dir })) {
      if (path.endsWith(".test.ts")) continue;
      const source = await Bun.file(`${import.meta.dir}/${path}`).text();
      expect({ path, eager: /^import (?!type )[^;]*from "pdf-lib"/m.test(source) }).toEqual({
        path,
        eager: false,
      });
    }
  });
});

describe("a chunked scan over a paced client", () => {
  test("a throttled range waits and the document still reads whole", async () => {
    const pdf = await pdfOf(3);
    let throttled = false;
    const sleeps: number[] = [];
    const client: ModelClient = {
      async request<T>() {
        if (!throttled) {
          throttled = true;
          throw Object.assign(new Error("model read failed with 429"), { status: 429 });
        }
        return { data: { candidates: [{ content: { parts: [{ text: "page" }] } }] } as T };
      },
    };
    const paced = pacedModelClient(client, {
      limiter: { take: async () => {} },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const read = chunkedReader((bytes) => readWithVertex(paced, "p", bytes, "m"), 1, 2);
    expect(await read(pdf, "application/pdf")).toBe("page\n\npage\n\npage");
    expect(sleeps).toEqual([MODEL_RATE_LIMIT_WAIT_MS]);
  });
});
