import { describe, expect, test } from "bun:test";
import { LlmConfigError, LlmHttpError, LlmResponseError, LlmTransportError } from "./errors.ts";
import { OPENAI_DEFAULT_RETRY, openAiChat, openAiEmbedder, readEmbeddings } from "./openai.ts";

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function fakeFetch(answer: (body: Record<string, unknown>, n: number) => Response) {
  const seen: Seen[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seen.push({ url, headers: init.headers as Record<string, string>, body });
    return answer(body, seen.length);
  }) as unknown as typeof fetch;
  return { f, seen };
}

const vectorsFor = (input: string[], dims: number) =>
  Response.json({
    // Out of order on purpose: the index decides.
    data: input
      .map((t, index) => ({ index, embedding: Array.from({ length: dims }, () => t.length) }))
      .reverse(),
  });

describe("openAiEmbedder", () => {
  test("posts batches to /embeddings and answers vectors in input order", async () => {
    const { f, seen } = fakeFetch((b) => vectorsFor(b.input as string[], 3));
    const e = openAiEmbedder({
      baseUrl: "http://127.0.0.1:9/v1/",
      model: "m",
      dims: 3,
      maxBatch: 2,
      fetch: f,
      prefix: "doc: ",
    });
    const v = await e.embed(["a", "bb", "ccc"]);
    expect(v).toEqual([
      [6, 6, 6],
      [7, 7, 7],
      [8, 8, 8],
    ]);
    expect(seen.map((s) => s.url)).toEqual([
      "http://127.0.0.1:9/v1/embeddings",
      "http://127.0.0.1:9/v1/embeddings",
    ]);
    expect(seen[0]?.body).toEqual({
      model: "m",
      input: ["doc: a", "doc: bb"],
      encoding_format: "float",
    });
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  test("sends the key as a bearer header and dimensions when asked", async () => {
    const { f, seen } = fakeFetch((b) => vectorsFor(b.input as string[], 2));
    await openAiEmbedder({
      baseUrl: "http://x/v1",
      model: "m",
      dims: 2,
      apiKey: "k1",
      sendDimensions: true,
      fetch: f,
    }).embed(["a"]);
    expect(seen[0]?.headers.authorization).toBe("Bearer k1");
    expect(seen[0]?.body.dimensions).toBe(2);
  });

  test("refuses an answer of the wrong width", async () => {
    const { f } = fakeFetch((b) => vectorsFor(b.input as string[], 4));
    const e = openAiEmbedder({ baseUrl: "http://x/v1", model: "m", dims: 3, fetch: f });
    await expect(e.embed(["a"])).rejects.toBeInstanceOf(LlmResponseError);
  });

  test("retries a 503 and scrubs the key from errors", async () => {
    const { f, seen } = fakeFetch((b, n) =>
      n < 2 ? new Response("busy", { status: 503 }) : vectorsFor(b.input as string[], 1),
    );
    const e = openAiEmbedder({
      baseUrl: "http://x/v1",
      model: "m",
      dims: 1,
      fetch: f,
      sleep: async () => {},
    });
    expect(await e.embed(["a"])).toEqual([[1]]);
    expect(seen.length).toBe(2);
    const bad = fakeFetch(() => new Response("bad key sk-secret", { status: 401 }));
    const err = await openAiEmbedder({
      baseUrl: "http://x/v1",
      model: "m",
      dims: 1,
      apiKey: "sk-secret",
      fetch: bad.f,
    })
      .embed(["a"])
      .catch((x) => x);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).body).toBe("bad key <redacted>");
    expect(bad.seen.length).toBe(1);
  });

  test("a refusal whose body breaks keeps its status and says why", async () => {
    const { f } = fakeFetch(
      () =>
        new Response(new ReadableStream({ start: (c) => c.error(new Error("near sk-secret")) }), {
          status: 403,
        }),
    );
    const e = openAiEmbedder({ baseUrl: "x", model: "m", dims: 1, apiKey: "sk-secret", fetch: f });
    await expect(e.embed(["a"])).rejects.toMatchObject({
      name: "LlmHttpError",
      status: 403,
      body: "",
      bodyError: "Error: near <redacted>",
    });
  });

  test("refuses bad options", () => {
    expect(() => openAiEmbedder({ baseUrl: "x", model: "m", dims: 0 })).toThrow(LlmConfigError);
    expect(() => openAiEmbedder({ baseUrl: "x", model: "", dims: 1 })).toThrow(LlmConfigError);
    expect(() => openAiEmbedder({ baseUrl: "x", model: "m", dims: 1, maxBatch: 0 })).toThrow(
      LlmConfigError,
    );
    expect(() => openAiChat({ baseUrl: "x", model: "" })).toThrow(LlmConfigError);
  });

  test("refuses a key a header cannot carry, without repeating it", async () => {
    const { f, seen } = fakeFetch(() => new Response("{}"));
    const e = openAiEmbedder({
      baseUrl: "http://x/v1",
      model: "m",
      dims: 1,
      apiKey: "k\u00e9y",
      fetch: f,
    });
    const err = await e.embed(["a"]).catch((x) => x);
    expect(err).toBeInstanceOf(LlmConfigError);
    expect(String(err)).not.toContain("k\u00e9y");
    expect(seen).toHaveLength(0);
  });

  test("retries a request that got no answer, then raises it scrubbed", async () => {
    let calls = 0;
    const down = (async () => {
      calls++;
      throw new Error("refused for sk-secret");
    }) as unknown as typeof fetch;
    const err = await openAiEmbedder({
      baseUrl: "http://x/v1",
      model: "m",
      dims: 1,
      apiKey: "sk-secret",
      fetch: down,
      sleep: async () => {},
    })
      .embed(["a"])
      .catch((x) => x);
    expect(err).toBeInstanceOf(LlmTransportError);
    expect((err as LlmTransportError).detail).toBe("refused for <redacted>");
    expect(calls).toBe(4);
  });

  test("retries a body that times out half read", async () => {
    const { f, seen } = fakeFetch((b, n) =>
      n < 2
        ? new Response(
            new ReadableStream({ start: (c) => c.error(new DOMException("late", "TimeoutError")) }),
          )
        : vectorsFor(b.input as string[], 1),
    );
    const sleep = async () => {};
    const e = openAiEmbedder({ baseUrl: "http://x/v1", model: "m", dims: 1, fetch: f, sleep });
    expect(await e.embed(["a"])).toEqual([[1]]);
    expect(seen).toHaveLength(2);
  });

  test("an answer that is not JSON is a response error", async () => {
    const { f } = fakeFetch(() => new Response("<html>"));
    const e = openAiEmbedder({ baseUrl: "http://x/v1", model: "m", dims: 1, fetch: f });
    await expect(e.embed(["a"])).rejects.toThrow("not JSON");
  });

  test("the default retry covers 408, 429, 5xx and transport only", () => {
    const r = OPENAI_DEFAULT_RETRY.retryable;
    expect(r({ kind: "status", status: 429, retryAfterMs: undefined })).toBe(true);
    expect(r({ kind: "status", status: 400, retryAfterMs: undefined })).toBe(false);
    expect(r({ kind: "transport", timeout: true })).toBe(true);
    expect(r({ kind: "response", reason: "missing" })).toBe(false);
  });
});

describe("readEmbeddings", () => {
  test("refuses a repeated index and a short list", () => {
    expect(() =>
      readEmbeddings(
        {
          data: [
            { index: 0, embedding: [1] },
            { index: 0, embedding: [2] },
          ],
        },
        2,
        1,
      ),
    ).toThrow(LlmResponseError);
    expect(() => readEmbeddings({ data: [] }, 1, 1)).toThrow(/expected 1 vectors/);
  });
});

describe("openAiChat", () => {
  test("posts to /chat/completions at temperature 0 and reads the message", async () => {
    const { f, seen } = fakeFetch(() =>
      Response.json({
        model: "served",
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }),
    );
    const chat = openAiChat({ baseUrl: "http://x/v1", model: "m", fetch: f });
    const r = await chat.complete({ messages: [{ role: "user", content: "hi" }], format: "json" });
    expect(r).toEqual({
      text: '{"ok":true}',
      model: "served",
      usage: { promptTokens: 3, completionTokens: 2 },
    });
    expect(seen[0]?.url).toBe("http://x/v1/chat/completions");
    expect(seen[0]?.body).toEqual({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0,
      response_format: { type: "json_object" },
    });
  });
  test("an answer that holds the key's text comes back whole; an error does not", async () => {
    const text = "none of the passages say";
    const { f } = fakeFetch(() => Response.json({ choices: [{ message: { content: text } }] }));
    const chat = openAiChat({ baseUrl: "http://x/v1", model: "m", apiKey: "none", fetch: f });
    expect((await chat.complete({ messages: [] })).text).toBe(text);
    const echo = fakeFetch(() => Response.json({ echoed: "sk-secret" }));
    const o = { baseUrl: "http://x/v1", model: "m", apiKey: "sk-secret", fetch: echo.f };
    const chatErr = await openAiChat(o)
      .complete({ messages: [] })
      .catch((x) => x);
    const embedErr = await openAiEmbedder({ ...o, dims: 1 })
      .embed(["a"])
      .catch((x) => x);
    for (const err of [chatErr, embedErr]) {
      expect(err).toBeInstanceOf(LlmResponseError);
      expect((err as LlmResponseError).body).toBe('{"echoed":"<redacted>"}');
    }
  });
  test("sendTemperature: false leaves the temperature out", async () => {
    const { f, seen } = fakeFetch(() =>
      Response.json({ choices: [{ message: { content: "hi" } }] }),
    );
    const o = { baseUrl: "http://x/v1", model: "m", fetch: f, sendTemperature: false };
    await openAiChat(o).complete({ messages: [], temperature: 0 });
    expect(seen[0]?.body).toEqual({ model: "m", messages: [] });
  });
  test("a server that reports no model or usage", async () => {
    const { f } = fakeFetch(() => Response.json({ choices: [{ message: { content: "hi" } }] }));
    const chat = openAiChat({ baseUrl: "http://x/v1", model: "m", fetch: f });
    expect(await chat.complete({ messages: [] })).toEqual({ text: "hi", model: "m", usage: null });
  });
  test("refuses an answer without content", async () => {
    const { f } = fakeFetch(() => Response.json({ choices: [] }));
    await expect(
      openAiChat({ baseUrl: "http://x/v1", model: "m", fetch: f }).complete({ messages: [] }),
    ).rejects.toBeInstanceOf(LlmResponseError);
  });
});
