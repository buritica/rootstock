import { describe, expect, test } from "bun:test";
import { fakeTime } from "../../serve/fakes.test-support.ts";
import { type RerankCandidate, rerank } from "../rerank.ts";
import {
  documentsScores,
  httpReranker,
  RerankHttpError,
  TEI_DEFAULT_MAX_BATCH,
  teiScores,
} from "./http.ts";

const cands = (n: number): RerankCandidate[] =>
  Array.from({ length: n }, (_, i) => ({ id: `d${i}`, text: `passage ${i}` }));

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: { query: string; texts: string[]; truncate?: boolean; raw_scores?: boolean };
}

/** A TEI stand-in: scores text "passage i" as i/100 and answers ranked by score, as TEI does. */
function teiServer(seen: Seen[], status = 200) {
  return (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seen.push({ url, headers: init.headers as Record<string, string>, body });
    if (status !== 200) return new Response('{"error":"Batch size error"}', { status });
    const ranks = body.texts
      .map((t: string, index: number) => ({ index, score: Number(t.split(" ")[1]) / 100 }))
      .sort((a: { score: number }, b: { score: number }) => b.score - a.score);
    return Response.json(ranks);
  }) as typeof fetch;
}

describe("httpReranker, tei shape", () => {
  test("posts { query, texts } and returns scores in candidate order", async () => {
    const seen: Seen[] = [];
    const scorer = httpReranker({
      fetch: teiServer(seen),
      shape: "tei",
      url: "http://127.0.0.1:8080/rerank",
      headers: { authorization: "Bearer x" },
    });
    const scores = await scorer("what?", cands(3), new AbortController().signal);
    expect(scores).toEqual([0, 0.01, 0.02]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("http://127.0.0.1:8080/rerank");
    expect(seen[0]?.headers).toMatchObject({
      "content-type": "application/json",
      authorization: "Bearer x",
    });
    expect(seen[0]?.body).toEqual({
      query: "what?",
      texts: ["passage 0", "passage 1", "passage 2"],
    });
  });

  test("splits past maxBatch (TEI's default client batch is 32) and stitches scores in order", async () => {
    const seen: Seen[] = [];
    const scorer = httpReranker({ fetch: teiServer(seen), shape: "tei", url: "u" });
    const scores = await scorer("q", cands(70), new AbortController().signal);
    expect(seen.map((s) => s.body.texts.length)).toEqual([32, 32, 6]);
    expect(scores).toEqual(Array.from({ length: 70 }, (_, i) => i / 100));
    seen.length = 0;
    await scorer("q", cands(2 * TEI_DEFAULT_MAX_BATCH), new AbortController().signal);
    expect(seen).toHaveLength(2); // an exact multiple sends no empty batch
  });

  test("sends truncate and raw_scores only when set", async () => {
    const seen: Seen[] = [];
    const scorer = httpReranker({
      fetch: teiServer(seen),
      shape: "tei",
      url: "u",
      truncate: true,
      rawScores: false,
    });
    await scorer("q", cands(1), new AbortController().signal);
    expect(seen[0]?.body).toMatchObject({ truncate: true, raw_scores: false });
    const off = httpReranker({ fetch: teiServer(seen), shape: "tei", url: "u", truncate: false });
    await off("q", cands(1), new AbortController().signal);
    expect(seen[1]?.body).toEqual({ query: "q", texts: ["passage 0"], truncate: false });
  });

  test.each([
    ["4 by default", undefined, 4],
    ["what is asked for", 2, 2],
  ])("requests in flight: %s", async (_label, concurrency, expected) => {
    let inFlight = 0;
    let peak = 0;
    const slow = (async (_url: string) => {
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(1);
      inFlight--;
      return Response.json([{ index: 0, score: 1 }]);
    }) as typeof fetch;
    const scorer = httpReranker({
      fetch: slow,
      shape: "tei",
      url: "u",
      maxBatch: 1,
      ...(concurrency === undefined ? {} : { concurrency }),
    });
    await scorer("q", cands(8), new AbortController().signal);
    expect(peak).toBe(expected);
  });

  test("no candidates, no request", async () => {
    const seen: Seen[] = [];
    const scorer = httpReranker({ fetch: teiServer(seen), shape: "tei", url: "u" });
    expect(await scorer("q", [], new AbortController().signal)).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  test("a non-2xx answer throws RerankHttpError with the status", async () => {
    const scorer = httpReranker({ fetch: teiServer([], 413), shape: "tei", url: "u" });
    const err = await scorer("q", cands(2), new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(RerankHttpError);
    expect(err.status).toBe(413);
    expect(err.message).toContain("Batch size error");
  });

  test("an error body that cannot be read still reports the status", async () => {
    const broken = (async (_url: string) => {
      const body = new ReadableStream({ start: (c) => c.error(new Error("reset")) });
      return new Response(body, { status: 502 });
    }) as typeof fetch;
    const scorer = httpReranker({ fetch: broken, shape: "tei", url: "u" });
    const err = await scorer("q", cands(1), new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(RerankHttpError);
    expect(err.status).toBe(502);
  });

  test("a 2xx that is not JSON throws RerankHttpError with the status", async () => {
    const html = (async (_url: string) => new Response("<html>proxy</html>")) as typeof fetch;
    const scorer = httpReranker({ fetch: html, shape: "tei", url: "u" });
    const err = await scorer("q", cands(1), new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(RerankHttpError);
    expect(err.status).toBe(200);
    expect(err.message).toContain("not JSON");
    expect(err.cause).toBeInstanceOf(SyntaxError);
  });

  test("a 2xx body that breaks off is not reported as the server's answer", async () => {
    const reset = new Error("reset");
    const broken = (async (_url: string) =>
      new Response(new ReadableStream({ start: (c) => c.error(reset) }))) as typeof fetch;
    const scorer = httpReranker({ fetch: broken, shape: "tei", url: "u" });
    const err = await scorer("q", cands(1), new AbortController().signal).catch((e) => e);
    expect(err).not.toBeInstanceOf(RerankHttpError);
  });

  test("a failed batch stops the batches not yet sent, through rerank or on its own", async () => {
    const seen: Seen[] = [];
    const ok = teiServer(seen);
    const refused = teiServer(seen, 500);
    // Only the first batch fails, so the other worker would carry on.
    const firstFails = ((url: string, init: RequestInit) =>
      (String(init.body).includes('"passage 0"') ? refused : ok)(url, init)) as typeof fetch;
    const scorer = httpReranker({
      fetch: firstFails,
      shape: "tei",
      url: "u",
      maxBatch: 1,
      concurrency: 2,
    });
    await expect(scorer("q", cands(50), new AbortController().signal)).rejects.toThrow(/500/);
    await Bun.sleep(5);
    expect(seen.length).toBeLessThan(20);

    seen.length = 0;
    const r = await rerank(cands(50), {
      query: "q",
      scorer,
      candidate: (c) => c,
      timers: fakeTime(),
    });
    await Bun.sleep(5);
    expect(r.outcome).toMatchObject({ applied: false, reason: "scorer_error" });
    expect(seen.length).toBeLessThan(20);
  });

  test("a wrong-shape answer names the batch and keeps the 2xx status", async () => {
    const short = (async (_url: string, init: RequestInit) => {
      const { texts } = JSON.parse(String(init.body)) as Seen["body"];
      const ranks = texts.map((_t, index) => ({ index, score: 1 }));
      return Response.json(texts.length === 2 ? ranks : ranks.slice(1));
    }) as typeof fetch;
    const scorer = httpReranker({ fetch: short, shape: "tei", url: "u", maxBatch: 2 });
    const err = await scorer("q", cands(3), new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(RerankHttpError);
    expect(err.status).toBe(200);
    expect(err.message).toContain("for candidates 2 to 2, but it leaves out candidate 2");
  });

  test("hands the signal to fetch, and an aborted signal sends nothing more", async () => {
    let signal: AbortSignal | undefined | null;
    const fetchFn = (async (_u: string, init: RequestInit) => {
      signal = init.signal;
      return Response.json([{ index: 0, score: 1 }]);
    }) as typeof fetch;
    const controller = new AbortController();
    await httpReranker({ fetch: fetchFn, shape: "tei", url: "u" })(
      "q",
      cands(1),
      controller.signal,
    );
    const why = new Error("caller");
    controller.abort(why);
    expect(signal?.reason).toBe(why);

    const seen: Seen[] = [];
    const aborted = httpReranker({ fetch: teiServer(seen), shape: "tei", url: "u" });
    await expect(aborted("q", cands(2), AbortSignal.abort())).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  test("refuses a bad maxBatch or concurrency at build time", () => {
    const f = teiServer([]);
    expect(() => httpReranker({ fetch: f, shape: "tei", url: "u", maxBatch: 0 })).toThrow(
      /maxBatch/,
    );
    expect(() => httpReranker({ fetch: f, shape: "tei", url: "u", concurrency: 0 })).toThrow(
      /concurrency/,
    );
    expect(() => httpReranker({ fetch: f, shape: "tei", url: "u", maxBatch: 1.5 })).toThrow(
      /maxBatch/,
    );
    expect(() => httpReranker({ fetch: f, shape: "tei", url: "u", concurrency: 1.5 })).toThrow(
      /concurrency/,
    );
  });
});

describe("teiScores (the TEI /rerank response fixture)", () => {
  // As documented in TEI's openapi.json: RerankResponse = [Rank { index, score, text? }], ranked by score.
  const fixture = [
    { index: 1, score: 0.9981, text: null },
    { index: 0, score: 0.0123 },
  ];

  test("puts ranked scores back in candidate order", () => {
    expect(teiScores(fixture, 2)).toEqual([0.0123, 0.9981]);
  });

  test.each([
    ["not an array", { results: [] }, 1],
    ["an index one past the end", [{ index: 1, score: 1 }], 1],
    ["a negative index", [{ index: -1, score: 1 }], 1],
    ["a fractional index", [{ index: 0.5, score: 1 }], 1],
    ["a null rank", [null], 1],
    ["a missing index", [{ index: 0, score: 1 }], 2],
    [
      "a repeated index",
      [
        { index: 0, score: 1 },
        { index: 0, score: 2 },
        { index: 1, score: 3 },
      ],
      2,
    ],
    ["a non-finite score", [{ index: 0, score: null }], 1],
  ])("refuses %s", (_label, json, n) => {
    expect(teiScores(json, n)).toBeString();
  });

  test("names a candidate by its position in the whole list, not in its batch", () => {
    expect(teiScores([{ index: 0, score: 1 }], 2, 32)).toBe("it leaves out candidate 33");
    expect(teiScores([{ index: 0, score: null }], 1, 32)).toBe(
      "its score for candidate 32 is null",
    );
  });
});

describe("httpReranker, documents shape (llama-server, vLLM, Jina, Cohere)", () => {
  test("posts { model, query, documents, top_n } and reads results[].relevance_score", async () => {
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const server = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seen.push({ url, body });
      const results = (body.documents as string[])
        .map((t, index) => ({ index, relevance_score: Number(t.split(" ")[1]) / 10 }))
        .reverse();
      return Response.json({ model: "r", results });
    }) as unknown as typeof fetch;
    const scorer = httpReranker({
      fetch: server,
      shape: "documents",
      url: "http://127.0.0.1:8082/v1/rerank",
      model: "reranker",
    });
    expect(await scorer("q", cands(3), new AbortController().signal)).toEqual([0, 0.1, 0.2]);
    expect(seen[0]?.body).toEqual({
      query: "q",
      documents: ["passage 0", "passage 1", "passage 2"],
      top_n: 3,
      model: "reranker",
    });
  });
  test("documentsScores names what is wrong", () => {
    expect(documentsScores({}, 1)).toBe("its body has no results array");
    expect(documentsScores({ results: [{ index: 0, relevance_score: 0.5 }] }, 2)).toBe(
      "it leaves out candidate 1",
    );
  });
});
