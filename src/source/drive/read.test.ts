import { describe, expect, test } from "bun:test";
import { errorStatus, retryAfterHeader } from "./errors.ts";
import { isModelRateLimit } from "./paced-model.ts";
import {
  fetchModelClient,
  MAX_IMAGE_BYTES as MAX_OCR_IMAGE_BYTES,
  MAX_SCAN_PDF_BYTES as MAX_OCR_PDF_BYTES,
  type ModelClient as OcrClient,
  vertexModelUrl as ocrUrl,
  vertexReader as ocrWithFallback,
  parseImageReading,
  readWithVertex,
} from "./read.ts";

const DEFAULT_OCR_MODEL = "gemini-3.5-flash-lite";
type OcrRequest = Parameters<OcrClient["request"]>[0];
const ocrPdf = (
  client: OcrClient,
  project: string,
  bytes: Uint8Array,
  model = DEFAULT_OCR_MODEL,
  mimeType?: string,
) => readWithVertex(client, project, bytes, model, mimeType);

function fake(response: unknown): OcrClient & { calls: OcrRequest[] } {
  const calls: OcrRequest[] = [];
  return {
    calls,
    async request<T>(opts: OcrRequest) {
      calls.push(opts);
      return { data: response as T };
    },
  };
}

describe("readWithVertex", () => {
  test("posts the PDF inline to the global generateContent URL and joins the text parts", async () => {
    const client = fake({
      candidates: [
        {
          finishReason: "STOP",
          content: { parts: [{ text: "page one\n\n" }, { text: "page two " }] },
        },
      ],
    });
    const text = await ocrPdf(client, "proj", new Uint8Array([1, 2, 3]));
    expect(text).toBe("page one\n\npage two");
    expect(client.calls[0]?.url).toBe(ocrUrl("proj", DEFAULT_OCR_MODEL));
    expect(client.calls[0]?.url).toContain("/locations/global/");
    expect(JSON.stringify(client.calls[0]?.data)).toContain("AQID"); // base64 of 1,2,3
  });

  test("a truncated transcription throws instead of being stored as the whole document", async () => {
    const client = fake({
      candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "half" }] } }],
    });
    await expect(ocrPdf(client, "p", new Uint8Array(1))).rejects.toThrow("token limit");
  });

  test("no candidate throws; an oversize PDF is refused before any call", async () => {
    await expect(ocrPdf(fake({}), "p", new Uint8Array(1))).rejects.toThrow("no candidate");
    const client = fake({});
    await expect(ocrPdf(client, "p", new Uint8Array(MAX_OCR_PDF_BYTES + 1))).rejects.toThrow(
      "inline limit",
    );
    expect(client.calls).toHaveLength(0);
  });
});

describe("images", () => {
  const ok = () =>
    fake({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "KIND: map" }] } }],
    });

  test("an image is sent with its own mime type and the describe prompt, under its own cap", async () => {
    const client = ok();
    await ocrPdf(client, "p", new Uint8Array(1), "m", "image/png");
    const body = JSON.stringify(client.calls[0]?.data);
    expect(body).toContain('"mimeType":"image/png"');
    expect(body).toContain("KIND:");
    expect(body).not.toContain("Transcribe all the text");
    // Over the image cap but under the PDF one: refused before any call.
    const big = ok();
    await expect(
      ocrPdf(big, "p", new Uint8Array(MAX_OCR_IMAGE_BYTES + 1), "m", "image/jpeg"),
    ).rejects.toThrow("inline limit");
    expect(big.calls).toHaveLength(0);
  });

  test("a mime type with no prompt is refused before any call", async () => {
    const client = ok();
    await expect(ocrPdf(client, "p", new Uint8Array(1), "m", "image/webp")).rejects.toThrow(
      "no reader",
    );
    expect(client.calls).toHaveLength(0);
  });

  test("ocrWithFallback forwards the mime type to the request", async () => {
    const client = ok();
    await ocrWithFallback(client, "p", ["m"])(new Uint8Array(1), "image/jpeg");
    expect(JSON.stringify(client.calls[0]?.data)).toContain('"mimeType":"image/jpeg"');
  });

  test("a PDF keeps the transcription prompt", async () => {
    const client = ok();
    await ocrPdf(client, "p", new Uint8Array(1));
    expect(JSON.stringify(client.calls[0]?.data)).toContain("Transcribe all the text");
  });

  test("parseImageReading splits the kind line from the description", () => {
    expect(parseImageReading("KIND: Chart\nRemittances by year.")).toEqual({
      kind: "chart",
      body: "Remittances by year.",
    });
    expect(parseImageReading("  KIND:map \n\nTwo lines\nhere ")).toEqual({
      kind: "map",
      body: "Two lines\nhere",
    });
    expect(parseImageReading("Remittances by year.")).toBeNull();
    expect(parseImageReading("KIND: chart")).toEqual({
      kind: "chart",
      body: "",
    });
    // The ways a model dresses the label must not cost a real chart its body.
    for (const answer of [
      "**KIND:** chart\nRemittances.",
      "KIND: chart.\nRemittances.",
      "KIND: chart — Remittances.",
      "```\nKIND: chart\nRemittances.\n```",
      "KIND: bar chart\nRemittances.",
      "KIND: line chart. Remittances.",
    ]) {
      expect(parseImageReading(answer)).toEqual({
        kind: "chart",
        body: "Remittances.",
      });
    }
  });
});

describe("vertexReader", () => {
  const notFound = new Error(
    "Publisher model `x` was not found or your project does not have access to it.",
  );
  const ok = {
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hi" }] } }],
  };

  test("skips a model Vertex does not serve, keeps the one that works, and does not retry the bad one", async () => {
    const tried: string[] = [];
    const client: OcrClient = {
      async request<T>(opts: OcrRequest) {
        tried.push(opts.url.split("/models/")[1] ?? "");
        if (opts.url.includes("/bad:")) throw notFound;
        return { data: ok as T };
      },
    };
    const seen: string[] = [];
    const ocr = ocrWithFallback(client, "p", ["bad", "good"], (m) => seen.push(m));
    expect(await ocr(new Uint8Array(1))).toBe("hi");
    expect(await ocr(new Uint8Array(1))).toBe("hi");
    expect(tried).toEqual(["bad:generateContent", "good:generateContent", "good:generateContent"]);
    expect(seen).toEqual(["good", "good"]);
  });

  test("concurrent reads that all hear not-found move on one model, not one per read", async () => {
    const tried: string[] = [];
    const client: OcrClient = {
      async request<T>(opts: OcrRequest) {
        const model = (opts.url.split("/models/")[1] ?? "").split(":")[0] ?? "";
        tried.push(model);
        await Promise.resolve();
        if (model === "bad") throw notFound;
        return { data: ok as T };
      },
    };
    const ocr = ocrWithFallback(client, "p", ["bad", "good", "last"]);
    expect(await Promise.all([1, 2, 3].map(() => ocr(new Uint8Array(1))))).toEqual([
      "hi",
      "hi",
      "hi",
    ]);
    expect(tried.filter((m) => m === "last")).toEqual([]);
  });

  test("a non-model error propagates, and exhausting the list throws", async () => {
    const boom: OcrClient = {
      async request() {
        throw new Error("quota exceeded");
      },
    };
    await expect(ocrWithFallback(boom, "p", ["a", "b"])(new Uint8Array(1))).rejects.toThrow(
      "quota exceeded",
    );
    const none: OcrClient = {
      async request() {
        throw notFound;
      },
    };
    await expect(ocrWithFallback(none, "p", ["a"])(new Uint8Array(1))).rejects.toThrow(
      "none of a is available",
    );
  });
});

describe("fetchModelClient", () => {
  test("posts JSON with the bearer token and the timeout, and answers the parsed body", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const timeouts: number[] = [];
    const client = fetchModelClient({
      http: async (url, init) => {
        seen.push({ url, init });
        return new Response(JSON.stringify({ ok: 1 }));
      },
      token: async () => "tok",
      timeoutSignal: (ms) => {
        timeouts.push(ms);
        return undefined;
      },
    });
    const res = await client.request<{ ok: number }>({
      url: "https://m.test/x",
      method: "POST",
      timeout: 9,
      data: { a: 1 },
    });
    expect(res).toEqual({ data: { ok: 1 } });
    expect(seen[0]?.url).toBe("https://m.test/x");
    expect(seen[0]?.init.method).toBe("POST");
    expect(seen[0]?.init.body).toBe('{"a":1}');
    const headers = seen[0]?.init.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe("Bearer tok");
    expect(timeouts).toEqual([9]);
  });

  test("a non-2xx throws with the status and the start of the body", async () => {
    const client = fetchModelClient({
      http: async () => new Response("x".repeat(400), { status: 404 }),
      token: async () => "tok",
      timeoutSignal: () => undefined,
    });
    const err = await client
      .request({ url: "https://m.test/x", method: "POST", timeout: 1, data: {} })
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe(`model read failed with 404: ${"x".repeat(300)}`);
    expect(errorStatus(err)).toBe(404);
  });

  test("a throttle carries its status and Retry-After for pacedModelClient", async () => {
    const client = fetchModelClient({
      http: async () => new Response("", { status: 429, headers: { "retry-after": "7" } }),
      token: async () => "tok",
      timeoutSignal: () => undefined,
    });
    const err = await client
      .request({ url: "https://m.test/x", method: "POST", timeout: 1, data: {} })
      .catch((e: unknown) => e);
    expect(isModelRateLimit(err)).toBe(true);
    expect(retryAfterHeader(err)).toBe("7");
  });
});
