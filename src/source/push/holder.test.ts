import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PullRef } from "../../runner/index.ts";
import type { ConnectorListing } from "../connector.ts";
import {
  createPushClient,
  type HolderArgs,
  type HolderConnector,
  type HolderRecord,
  type HolderRow,
  type HolderState,
  memoryHolderState,
  type PushClient,
  type PushFailure,
  runHolder,
} from "./index.ts";

type Doc = { externalId: string; contentHash: string; body: string };

const DOWN: PushFailure = { ok: false, kind: "unreachable", reason: "connection refused" };
const CLOCK = 1_000_000;

/** A source, an app that takes what it is given, and a log of the calls in order. */
function world(files: Record<string, string>) {
  const source = new Map(Object.entries(files));
  const app = new Map<string, string>();
  const calls: string[] = [];
  const hash = (body: string) => `h:${body}`;
  const w = {
    source,
    app,
    calls,
    now: CLOCK,
    /** Set to change what the connector says about its listing. */
    listing: {} as Partial<ConnectorListing<PullRef>>,
    /** Refs for these ids only; the others are `present`. Null: every ref. */
    looked: null as readonly string[] | null,
    manifestAnswer: null as PushFailure | null,
    truncated: false,
    recordsAnswer: (_batch: readonly HolderRecord[]): PushFailure | null => null,
    verdictOf: (_id: string): string | null => "indexed",
    state: memoryHolderState() as HolderState,
  };
  const connector: HolderConnector<PullRef, Doc> = {
    surface: "notes",
    list: async () => ({
      refs: [...source]
        .filter(([id]) => w.looked === null || w.looked.includes(id))
        .map(([externalId, body]) => ({ externalId, contentHash: hash(body) })),
      present: new Set(source.keys()),
      complete: true,
      ...w.listing,
    }),
    fetch: async (ref) => {
      const body = source.get(ref.externalId);
      if (body === undefined) throw new Error("no such file");
      return { externalId: ref.externalId, contentHash: hash(body), body };
    },
    refOf: async (id) => (source.has(id) ? { externalId: id } : null),
  };
  const client: Pick<PushClient, "pushRecords" | "pushManifest"> = {
    async pushManifest(_surface, entries, options) {
      calls.push(`manifest ${entries.map((e) => e.id).join(",")}${options?.emptied ? "!" : ""}`);
      if (w.manifestAnswer) return w.manifestAnswer;
      const listed = new Set(entries.map((e) => e.id));
      for (const id of app.keys()) if (!listed.has(id)) app.delete(id);
      const stale = entries.filter((e) => app.get(e.id) !== e.contentHash).map((e) => e.id);
      return { ok: true, reconciled: {}, stale, staleTruncated: w.truncated };
    },
    async pushRecords(_surface, records) {
      calls.push(`records ${records.map((r) => r.id).join(",")}`);
      const failed = w.recordsAnswer(records);
      if (failed) return failed;
      const results: { id: string; status: string }[] = [];
      const counts: Record<string, number> = {};
      for (const r of records) {
        const status = w.verdictOf(r.id);
        if (status === null) continue;
        if (status === "indexed") app.set(r.id, r.contentHash);
        results.push({ id: r.id, status });
        counts[status] = (counts[status] ?? 0) + 1;
      }
      return { ok: true, results, counts };
    },
  };
  const run = (o: Partial<HolderArgs<PullRef, Doc>> = {}) => {
    calls.length = 0;
    return runHolder({
      connector,
      client,
      state: w.state,
      now: () => w.now,
      toRecord: (d) => ({
        id: d.externalId,
        contentHash: d.contentHash,
        updatedAt: "2026-03-01T00:00:00.000Z",
        body: d.body,
      }),
      ...o,
    });
  };
  const rows = async () =>
    Object.fromEntries(
      [...(await w.state.load())].map(([id, r]: [string, HolderRow]) => [id, r.status]),
    );
  return Object.assign(w, { connector, client, run, rows });
}

test("a first pass sends the manifest, pushes what the app lacks and seeds the rest", async () => {
  const w = world({ a: "1", b: "2", c: "3" });
  w.app.set("a", "h:1").set("b", "h:old");
  const report = await w.run();
  expect(w.calls).toEqual(["manifest a,b,c", "records b,c"]);
  expect(report.firstPass).toBe(true);
  expect(report.seeded).toBe(1);
  expect(report.counts).toEqual({ indexed: 2, unchanged: 0, skipped: 0, retry: 0, error: 0 });
  expect(await w.rows()).toEqual({ a: "unchanged", b: "indexed", c: "indexed" });

  await w.run();
  expect(w.calls).toEqual(["manifest a,b,c"]);
});

test("a truncated stale list seeds nothing", async () => {
  const w = world({ a: "1", b: "2" });
  w.app.set("a", "h:1").set("b", "h:2");
  w.truncated = true;
  const report = await w.run();
  expect(report.seeded).toBe(0);
  expect(w.calls).toEqual(["manifest a,b", "records a,b"]);
});

test("a first pass whose manifest fails sends no body and seeds nothing", async () => {
  const w = world({ a: "1" });
  w.manifestAnswer = DOWN;
  const report = await w.run();
  expect(w.calls).toEqual(["manifest a"]);
  expect(report.manifest).toEqual({ sent: true, emptied: false, outcome: DOWN });
  expect(report.unsettled.held).toEqual(["a"]);
  expect(await w.rows()).toEqual({});
});

test("a rename's new body waits until the app has taken the removal", async () => {
  const w = world({ a: "1", keep: "k" });
  await w.run();
  w.source.delete("a");
  w.source.set("b", "1");
  w.manifestAnswer = DOWN;
  let report = await w.run({ manifestEveryMs: 60_000 });
  expect(w.calls).toEqual(["manifest keep,b"]);
  expect(report.removed).toEqual(["a"]);
  expect(report.unsettled.held).toEqual(["b"]);

  // The removal was forgotten, but the debt was not: still first, still not on the clock.
  w.manifestAnswer = null;
  report = await w.run({ manifestEveryMs: 60_000 });
  expect(w.calls).toEqual(["manifest keep,b", "records b"]);
  expect(report.removed).toEqual([]);
  await w.run({ manifestEveryMs: 60_000 });
  expect(w.calls).toEqual([]);
});

test("with nothing owed, a failed manifest does not hold bodies back", async () => {
  const w = world({ a: "1" });
  await w.run();
  w.source.set("a", "2");
  w.manifestAnswer = DOWN;
  await w.run();
  expect(w.calls).toEqual(["manifest a", "records a"]);
});

test("manifestEveryMs spaces the manifests nothing forces", async () => {
  const w = world({ a: "1" });
  await w.run({ manifestEveryMs: 1000 });
  w.now += 999;
  w.source.set("a", "2");
  const report = await w.run({ manifestEveryMs: 1000 });
  expect(w.calls).toEqual(["records a"]);
  expect(report.manifest).toEqual({ sent: false, why: "not-due" });
  w.now += 1;
  await w.run({ manifestEveryMs: 1000 });
  expect(w.calls).toEqual(["manifest a"]);
});

test("a present id with no ref is listed at its stored hash, and pushed only when the app asks", async () => {
  const w = world({ a: "1", b: "2" });
  await w.run();
  w.source.set("a", "changed, not looked at").set("new", "3");
  w.looked = [];
  let report = await w.run();
  expect(w.calls).toEqual(["manifest a,b"]);
  expect(report.unhashed).toEqual(["new"]);
  expect(report.removed).toEqual([]);

  w.app.delete("b");
  report = await w.run();
  expect(w.calls).toEqual(["manifest a,b", "records b"]);
});

test("an incomplete listing sends no manifest and removes nothing, but pushes changes", async () => {
  const w = world({ a: "1", b: "2" });
  await w.run();
  w.source.delete("b");
  w.source.set("a", "2");
  w.listing = { complete: { complete: false, reason: "half the folder is missing" } };
  let report = await w.run();
  expect(w.calls).toEqual(["records a"]);
  expect(report.manifest).toEqual({
    sent: false,
    why: "incomplete",
    detail: "half the folder is missing",
  });
  expect(await w.rows()).toEqual({ a: "indexed", b: "indexed" });

  // The source says b is gone, and nobody can tell the app yet: bodies wait.
  w.source.set("a", "3");
  w.listing = { ...w.listing, gone: ["b"] };
  report = await w.run();
  expect(w.calls).toEqual([]);
  expect(report.unsettled.held).toEqual(["a"]);
  expect(await w.rows()).toEqual({ a: "indexed", b: "indexed" });
});

test("an empty listing goes out only when declared, and then says so every time", async () => {
  const w = world({ a: "1" });
  await w.run();
  w.source.clear();
  const report = await w.run();
  expect(w.calls).toEqual([]);
  expect(report.manifest).toEqual({ sent: false, why: "empty" });
  expect(await w.rows()).toEqual({ a: "indexed" });

  w.listing = { empty: "declared" };
  await w.run();
  expect(w.calls).toEqual(["manifest !"]);
  await w.run();
  expect(w.calls).toEqual(["manifest !"]);
});

test("a gone id beats its own ref", async () => {
  const w = world({ a: "1", b: "2" });
  await w.run();
  w.source.set("b", "3");
  w.listing = { gone: ["b"] };
  const report = await w.run();
  expect(w.calls).toEqual(["manifest a"]);
  expect(report.removed).toEqual(["b"]);
});

test("skipped is remembered until the record changes; retry, error and unknown words are pushed again", async () => {
  const w = world({ a: "1", b: "1", c: "1", d: "1", e: "1" });
  const words: Record<string, string | null> = {
    a: "skipped",
    b: "retry",
    c: "error",
    d: "a-later-word",
    e: null,
  };
  w.verdictOf = (id) => words[id] ?? null;
  await w.run();
  expect(await w.rows()).toEqual({
    a: "skipped",
    b: "retry",
    c: "error",
    d: "error",
    e: "error",
  });
  w.now += 1;
  await w.run({ manifestEveryMs: 1000 });
  expect(w.calls).toEqual(["records b,c,d,e"]);
  w.source.set("a", "2");
  await w.run({ manifestEveryMs: 1000 });
  expect(w.calls).toEqual(["records a,b,c,d,e"]);
});

test("a failed batch ends the pass, and what was not answered is stored as owed", async () => {
  const w = world({ a: "1", b: "2", c: "3", d: "4", e: "5" });
  w.recordsAnswer = (batch) => (batch.some((r) => r.id === "c") ? DOWN : null);
  const report = await w.run({ limits: { maxRecords: 2, maxBodyBytes: 100 } });
  expect(w.calls).toEqual(["manifest a,b,c,d,e", "records a,b", "records c,d"]);
  expect(report.failure).toEqual(DOWN);
  expect(report.unsettled.unsent).toEqual(["c", "d", "e"]);
  // The failed batch may have landed: its rows say no verdict (`error`), so it goes again.
  expect(await w.rows()).toEqual({ a: "indexed", b: "indexed", c: "error", d: "error" });
});

test("a pass that dies after a batch landed still makes the next pass report its removal first", async () => {
  const w = world({ keep: "k" });
  await w.run({ manifestEveryMs: 60_000 });
  w.source.set("a", "1");
  const state = w.state;
  w.state = {
    ...state,
    put: (rows) => {
      if (rows.some((r) => r.id === "a" && r.status === "indexed")) throw new Error("killed");
      return state.put(rows);
    },
  };
  await expect(w.run({ manifestEveryMs: 60_000 })).rejects.toThrow("killed");
  expect(w.app.has("a")).toBe(true);
  expect(await w.rows()).toEqual({ keep: "indexed", a: "error" });

  // Renamed before the next pass: the app must hear a is gone before b arrives.
  w.state = state;
  w.source.delete("a");
  w.source.set("b", "1");
  const report = await w.run({ manifestEveryMs: 60_000 });
  expect(report.removed).toEqual(["a"]);
  expect(w.calls).toEqual(["manifest keep,b", "records b"]);
});

test("a first pass whose listing leaves ids unhashed sends no manifest", async () => {
  // A holder that lost its state: the app still holds b, which the connector did not look at.
  const w = world({ a: "1", b: "2" });
  w.app.set("b", "h:2");
  w.looked = ["a"];
  const report = await w.run();
  expect(w.calls).toEqual([]);
  expect(report.manifest).toEqual({
    sent: false,
    why: "incomplete",
    detail: "1 present id has no hash on a first pass",
  });
  expect(report.unhashed).toEqual(["b"]);
  expect(report.unsettled.held).toEqual(["a"]);
  expect(w.app.has("b")).toBe(true);

  w.looked = null;
  await w.run();
  expect(w.calls).toEqual(["manifest a,b", "records a"]);
});

test("an id the app's answer leaves out is reported and pushed again", async () => {
  const w = world({ a: "1", b: "2" });
  w.verdictOf = (id) => (id === "b" ? null : "indexed");
  const report = await w.run();
  expect(report.unsettled.unanswered).toEqual(["b"]);
  expect(await w.rows()).toEqual({ a: "indexed", b: "error" });
  w.verdictOf = () => "indexed";
  await w.run();
  expect(w.calls).toEqual(["manifest a,b", "records b"]);
});

test("a record over the ceiling alone is reported and does not stop the others", async () => {
  const w = world({ big: "x".repeat(20), small: "1" });
  const report = await w.run({ limits: { maxRecords: 5, maxBodyBytes: 10 } });
  expect(w.calls).toEqual(["manifest big,small", "records small"]);
  expect(report.unsettled.oversize).toEqual(["big"]);
});

test("maxRecords defers the tail to the next pass", async () => {
  const w = world({ a: "1", b: "2", c: "3" });
  const report = await w.run({ maxRecords: 2 });
  expect(report.unsettled.deferred).toEqual(["c"]);
  await w.run({ maxRecords: 2 });
  expect(w.calls).toEqual(["manifest a,b,c", "records c"]);
});

test("a fetch that throws leaves its record for the next pass", async () => {
  const w = world({ a: "1", b: "2" });
  const seen: string[] = [];
  const fetch = w.connector.fetch;
  const report = await w.run({
    connector: {
      ...w.connector,
      fetch: async (ref) => {
        if (ref.externalId === "a") throw new Error("evicted");
        return fetch(ref);
      },
    },
    onFetchError: (id, err) => {
      seen.push(`${id}: ${(err as Error).message}`);
      throw new Error("a bad log line");
    },
  });
  expect(seen).toEqual(["a: evicted"]);
  expect(report.unsettled.unread).toEqual(["a"]);
  expect(await w.rows()).toEqual({ b: "indexed" });
});

test("a row is stamped with the pass's start, looked-at and unchanged ones too", async () => {
  const w = world({ a: "1", b: "2" });
  await w.run();
  w.now += 500;
  w.looked = ["a"];
  await w.run();
  const rows = await w.state.load();
  expect(rows.get("a")?.at).toBe(CLOCK + 500);
  expect(rows.get("b")?.at).toBe(CLOCK);
});

test("a removal is marked owed before its row is forgotten", async () => {
  const w = world({ a: "1", b: "2" });
  await w.run();
  w.source.delete("b");
  const state = w.state;
  w.state = {
    ...state,
    forget: () => {
      throw new Error("disk full");
    },
  };
  await expect(w.run()).rejects.toThrow("disk full");
  expect(await state.getMark("manifest_owed")).toBe(CLOCK);
});

test("bad input is refused before anything is sent", async () => {
  const w = world({ a: "1" });
  await expect(w.run({ maxRecords: 0 })).rejects.toThrow("maxRecords");
  await expect(w.run({ manifestEveryMs: Number.NaN })).rejects.toThrow("manifestEveryMs");
  w.listing = { refs: [{ externalId: "a" }] };
  await expect(w.run()).rejects.toThrow("ref a has no contentHash");
  expect(w.calls).toEqual([]);
});

test("the wire is the one a 0.27.0 client sends", async () => {
  // Holders and apps upgrade apart: these bytes may gain optional fields, never change.
  const w = world({ a: "1" });
  const sent: string[] = [];
  const client = createPushClient({
    baseUrl: "https://app.example",
    timeoutSignal: () => undefined,
    http: async (url, init) => {
      sent.push(`${new URL(url).pathname} ${String(init.body)}`);
      return Response.json(
        url.endsWith("/manifest")
          ? { reconciled: { archived: 0 }, stale: ["a"] }
          : { results: [{ id: "a", status: "indexed" }] },
      );
    },
  });
  await w.run({ client });
  w.source.clear();
  w.listing = { empty: "declared" };
  await w.run({ client });
  expect(sent).toEqual([
    '/ingest/manifest {"surface":"notes","entries":[{"id":"a","contentHash":"h:1"}]}',
    '/ingest {"surface":"notes","records":[{"id":"a","contentHash":"h:1","updatedAt":"2026-03-01T00:00:00.000Z","body":"1"}]}',
    '/ingest/manifest {"surface":"notes","entries":[],"emptied":true}',
  ]);
});

test("the holder's half loads nothing from the platform: what it takes from there is a type", () => {
  const dir = import.meta.dir;
  for (const file of readdirSync(dir).filter((f) => !f.endsWith(".test.ts"))) {
    const text = readFileSync(join(dir, file), "utf8");
    for (const line of text.split("\n").filter((l) => /from "\.\.\//.test(l))) {
      expect(`${file}: ${line}`).toContain("import type ");
    }
  }
});
