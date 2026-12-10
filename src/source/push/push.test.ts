import { describe, expect, test } from "bun:test";
import {
  batchRecords,
  createPushClient,
  defaultRecordsTimeoutMs,
  type HolderRecord,
  type PushClientOptions,
} from "./index.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function harness(
  route: (url: string, init: RequestInit) => Response | Promise<Response>,
  o: Partial<PushClientOptions> = {},
) {
  const sent: { url: string; body: unknown; auth: string | undefined; timeoutMs: number }[] = [];
  let lastTimeout = 0;
  const client = createPushClient({
    baseUrl: "https://app.example/base/",
    token: "tok",
    http: async (url, init) => {
      const headers = init.headers as Record<string, string>;
      sent.push({
        url,
        body: JSON.parse(String(init.body)),
        auth: headers.Authorization,
        timeoutMs: lastTimeout,
      });
      return route(url, init);
    },
    timeoutSignal: (ms) => {
      lastTimeout = ms;
      return undefined;
    },
    ...o,
  });
  return { client, sent };
}

const record = (id: string, body = "text"): HolderRecord => ({
  id,
  contentHash: `h-${id}`,
  updatedAt: "2026-03-01T00:00:00.000Z",
  body,
});

describe("pushRecords", () => {
  test("posts the surface and records, and counts the verdicts", async () => {
    const { client, sent } = harness(() =>
      json({
        results: [
          { id: "a", status: "indexed" },
          { id: "b", status: "retry", reason: "write contention" },
          { id: "c", status: "brand-new-word" },
          { status: "indexed" },
        ],
      }),
    );
    const out = await client.pushRecords("notes", [record("a"), record("b"), record("c")]);
    expect(sent[0]).toEqual({
      url: "https://app.example/base/ingest",
      body: { surface: "notes", records: [record("a"), record("b"), record("c")] },
      auth: "Bearer tok",
      timeoutMs: 65_000,
    });
    expect(out).toEqual({
      ok: true,
      results: [
        { id: "a", status: "indexed" },
        { id: "b", status: "retry", reason: "write contention" },
        { id: "c", status: "brand-new-word" },
      ],
      counts: { indexed: 1, unchanged: 0, skipped: 0, retry: 1, error: 0, other: 1 },
    });
  });

  test("an empty push sends nothing", async () => {
    const { client, sent } = harness(() => json({}));
    expect(await client.pushRecords("notes", [])).toMatchObject({ ok: true, results: [] });
    expect(sent).toHaveLength(0);
  });

  test("a batch over the ceilings is rejected locally, never split", async () => {
    const { client, sent } = harness(() => json({}), {
      limits: { maxRecords: 2, maxBodyBytes: 10 },
    });
    expect(await client.pushRecords("n", [record("a"), record("b"), record("c")])).toMatchObject({
      ok: false,
      kind: "rejected",
    });
    expect(await client.pushRecords("n", [record("a", "ñññññññ")])).toMatchObject({
      ok: false,
      kind: "rejected",
      reason: "14 bytes of bodies exceeds the limit of 10; split the batch",
    });
    expect(sent).toHaveLength(0);
  });

  test("never throws: a timeout is unknown, no answer is unreachable, an error status is refused", async () => {
    const timeout = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    const a = harness(() => {
      throw timeout;
    });
    expect(await a.client.pushRecords("n", [record("a")])).toEqual({
      ok: false,
      kind: "unknown",
      reason: "The operation timed out.",
    });
    const b = harness(() => {
      throw new TypeError("connection refused");
    });
    expect(await b.client.pushRecords("n", [record("a")])).toMatchObject({ kind: "unreachable" });
    const c = harness(() => json({ error: "record limit" }, 413));
    expect(await c.client.pushRecords("n", [record("a")])).toEqual({
      ok: false,
      kind: "refused",
      reason: "HTTP 413: record limit",
      httpStatus: 413,
    });
    const d = harness(() => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await d.client.pushRecords("n", [record("a")])).toMatchObject({
      kind: "refused",
      reason: "HTTP 502",
    });
  });

  test("a body cut off by the timeout is unknown, not invalid", async () => {
    const timeout = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    const { client } = harness(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"results":['));
              controller.error(timeout);
            },
          }),
        ),
    );
    expect(await client.pushRecords("n", [record("a")])).toEqual({
      ok: false,
      kind: "unknown",
      reason: "The operation timed out.",
    });
  });

  test("a local bug is rejected before any request, never reported as unreachable", async () => {
    const bad = harness(() => json({ results: [] }), { baseUrl: "not a url" });
    expect(await bad.client.pushRecords("n", [record("a")])).toMatchObject({
      ok: false,
      kind: "rejected",
    });
    expect(bad.sent).toHaveLength(0);
    const { client, sent } = harness(() => json({ results: [] }));
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await client.pushRecords("n", [{ ...record("a"), meta: cyclic }])).toMatchObject({
      ok: false,
      kind: "rejected",
    });
    expect(await client.pushRecords("n", [{ ...record("a"), meta: { n: 1n } }])).toMatchObject({
      ok: false,
      kind: "rejected",
    });
    expect(sent).toHaveLength(0);
  });

  test("a 2xx of the wrong shape is invalid, never read optimistically", async () => {
    const a = harness(() => json({ ok: true }));
    expect(await a.client.pushRecords("n", [record("a")])).toMatchObject({ kind: "invalid" });
    const b = harness(() => new Response("not json"));
    expect(await b.client.pushRecords("n", [record("a")])).toMatchObject({ kind: "invalid" });
  });
});

describe("pushManifest", () => {
  test("sends the whole listing with emptied and extra fields, reads counts and stale ids", async () => {
    const { client, sent } = harness(() =>
      json({
        reconciled: { archived: 1, parked: 2, resurrected: -4 },
        stale: ["a", 7],
        staleTruncated: true,
      }),
    );
    const out = await client.pushManifest("notes", [{ id: "a", contentHash: "h" }], {
      extra: { windowStart: "2026-03-01", surface: "ignored" },
    });
    expect(sent[0]?.url).toBe("https://app.example/base/ingest/manifest");
    expect(sent[0]?.body).toEqual({
      windowStart: "2026-03-01",
      surface: "notes",
      entries: [{ id: "a", contentHash: "h" }],
    });
    expect(sent[0]?.timeoutMs).toBe(30_000);
    expect(out).toEqual({
      ok: true,
      reconciled: { archived: 1, parked: 2 },
      stale: ["a"],
      staleTruncated: true,
    });
  });

  test("emptied goes only with an empty listing", async () => {
    const { client, sent } = harness(() => json({ reconciled: {}, stale: [] }));
    expect(
      await client.pushManifest("n", [{ id: "a", contentHash: "h" }], { emptied: true }),
    ).toMatchObject({
      kind: "rejected",
    });
    expect(sent).toHaveLength(0);
    await client.pushManifest("n", [], { emptied: true });
    expect(sent[0]?.body).toEqual({ surface: "n", entries: [], emptied: true });
  });

  test("a refused reconcile is carried out with its counts", async () => {
    const { client } = harness(() =>
      json({
        reconciled: { refused: "brake", planned: 60, held: 100 },
        stale: [],
        staleTruncated: false,
      }),
    );
    expect(await client.pushManifest("n", [])).toEqual({
      ok: true,
      reconciled: { planned: 60, held: 100 },
      refused: "brake",
      stale: [],
      staleTruncated: false,
    });
  });

  test("an answer with no stale list reads as nothing stale", async () => {
    const { client } = harness(() => json({ reconciled: { archived: 0 } }));
    expect(await client.pushManifest("n", [])).toEqual({
      ok: true,
      reconciled: { archived: 0 },
      stale: [],
      staleTruncated: false,
    });
  });

  test("no reconcile counts is invalid", async () => {
    const { client } = harness(() => json({ stale: [] }));
    expect(await client.pushManifest("n", [])).toMatchObject({ ok: false, kind: "invalid" });
  });
});

describe("batching", () => {
  test("batchRecords keeps order inside both ceilings and sets aside a record too big alone", () => {
    const recs = [
      record("a", "xx"),
      record("b", "xxxx"),
      record("c", "xxxxxxxxxxxx"),
      record("d", "x"),
      record("e", "x"),
    ];
    const { batches, oversize } = batchRecords(recs, { maxRecords: 2, maxBodyBytes: 6 });
    expect(batches.map((b) => b.map((r) => r.id))).toEqual([
      ["a", "b"],
      ["d", "e"],
    ]);
    expect(oversize.map((r) => r.id)).toEqual(["c"]);
  });

  test("the records timeout grows with the batch and is capped", () => {
    expect([0, 1, 2, 100].map(defaultRecordsTimeoutMs)).toEqual([45_000, 45_000, 55_000, 300_000]);
  });
});
