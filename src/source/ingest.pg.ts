import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Sql } from "../db/index.ts";
import { openTestTransactor, type TestTransactor } from "../db/transactor.pg-support.ts";
import type { RunLock } from "../lock/index.ts";
import { schemaFactory } from "../migrate/fixtures.pg-support.ts";
import {
  cursorOf,
  quarantineRows,
  type RunnerEnv,
  runnerEnv,
  runRows,
} from "../runner/fixtures.pg-support.ts";
import type { PullRef } from "../runner/index.ts";
import {
  type FailureKind,
  type Loader,
  type LoaderRun,
  type LoaderSession,
  opaque,
} from "./connector.ts";
import { type IngestConnector, type IngestRefsByRef, ingestRefs } from "./ingest.ts";

// ingestRefs against a real server: given refs (a webhook) and given docs (a
// push) into a loader over a table of the case's own schema.

let main: TestTransactor;
let sql: Sql;
const { schema, dropAll } = schemaFactory("rs_ingest");
const held: RunLock[] = [];

beforeAll(() => {
  main = openTestTransactor();
  sql = main.transactor.sql;
});
afterEach(async () => {
  for (const lock of held.splice(0)) await lock.release();
});
afterAll(async () => {
  await dropAll(sql);
  await main.close();
});

interface Doc {
  externalId: string;
  contentHash: string;
  body: string;
}

function world(init: Record<string, string>) {
  const items = new Map(Object.entries(init));
  const fetched: string[] = [];
  const failing = new Map<string, FailureKind>();
  const connector: IngestConnector<PullRef, Doc> = {
    surface: "mem",
    hashRule: opaque("version"),
    async fetch(ref) {
      fetched.push(ref.externalId);
      const kind = failing.get(ref.externalId);
      if (kind !== undefined) throw Object.assign(new Error(`boom ${ref.externalId}`), { kind });
      const v = items.get(ref.externalId);
      if (v === undefined) throw Object.assign(new Error("gone"), { kind: "gone" });
      return { externalId: ref.externalId, contentHash: v, body: `body of ${ref.externalId}` };
    },
    classify: (err) =>
      err instanceof Error && "kind" in err ? (err.kind as FailureKind) : "transient",
  };
  return { items, fetched, failing, connector };
}

interface Env extends RunnerEnv {
  T: string;
  settled: { committed: boolean; ids: readonly string[] }[];
  loader: Loader<Doc>;
}

async function fresh(): Promise<Env> {
  const env = await runnerEnv(main.transactor, schema(), held);
  const T = `"${env.sc}".ingest_docs`;
  await sql.unsafe(`CREATE TABLE ${T} (external_id text PRIMARY KEY, content_hash text)`);
  const settled: Env["settled"] = [];
  const loader: Loader<Doc> = {
    surface: "mem",
    commit: "batch",
    open: () => ({
      async existing(ids) {
        const rows = await sql.unsafe<{ external_id: string; content_hash: string }>(
          `SELECT external_id, content_hash FROM ${T} WHERE external_id IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
          [JSON.stringify(ids)],
        );
        return new Map(rows.map((r) => [r.external_id, r.content_hash]));
      },
      async load(doc, _ctx, h) {
        if (doc.body === "poison") throw new Error("bad body");
        await h.sql.unsafe(
          `INSERT INTO ${T} (external_id, content_hash) VALUES ($1, $2)
           ON CONFLICT (external_id) DO UPDATE SET content_hash = $2`,
          [doc.externalId, doc.contentHash],
        );
      },
      settled: (s) => {
        settled.push(s);
      },
    }),
  };
  return { ...env, T, settled, loader };
}

function withSession(env: Env, over: Partial<LoaderSession<Doc>>): Loader<Doc> {
  return { ...env.loader, open: (r) => ({ ...env.loader.open(r), ...over }) };
}

async function stored(env: Env): Promise<Record<string, string>> {
  const rows = await sql.unsafe<{ external_id: string; content_hash: string }>(
    `SELECT external_id, content_hash FROM ${env.T} ORDER BY external_id`,
  );
  return Object.fromEntries(rows.map((r) => [r.external_id, r.content_hash]));
}

const JOB = "alpha-sync";
/** A run for a session opened outside `ingestRefs`: the fixture loader reads none of it. */
const RUN: LoaderRun = {
  job: JOB,
  mode: "incremental",
  listMode: "incremental",
  runId: "",
  listing: null,
};

async function byRef(
  env: Env,
  w: ReturnType<typeof world>,
  refs: PullRef[],
  over: Partial<IngestRefsByRef<PullRef, Doc, unknown>> = {},
) {
  const lock = await env.acquire(JOB);
  try {
    return await ingestRefs<PullRef, Doc, unknown>(
      {
        job: JOB,
        mode: "incremental",
        refs,
        connector: w.connector,
        loader: env.loader,
        tx: main.transactor,
        runs: env.runs,
        quarantine: env.quarantine,
        lock,
        batchSize: 2,
        ...over,
      },
      env.deps,
    );
  } finally {
    await lock.release();
  }
}

const ids = (...xs: string[]) => xs.map((externalId) => ({ externalId }));

describe("ingestRefs by ref", () => {
  test("writes, answers a verdict per input in order, writes a run row and no cursor", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    const r = await byRef(env, w, ids("c", "a", "b"));
    expect(r.status).toBe("ok");
    expect(r.verdicts).toEqual([
      { id: "c", status: "indexed" },
      { id: "a", status: "indexed" },
      { id: "b", status: "indexed" },
    ]);
    expect(await stored(env)).toEqual({ a: "1", b: "1", c: "1" });
    expect(r.written).toBe(3);
    const rows = await runRows(sql, env);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("ok");
    expect(await cursorOf(sql, env, JOB)).toBeUndefined();
    expect(env.settled.filter((s) => s.committed).flatMap((s) => s.ids)).toEqual(["c", "a", "b"]);
  });

  test("unchanged: a matching stored hash after fetch, and a ref hash skipped before fetch", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    await byRef(env, w, ids("a", "b"));
    w.fetched.length = 0;
    const r = await byRef(env, w, [{ externalId: "a" }, { externalId: "b", contentHash: "1" }]);
    expect(r.verdicts).toEqual([
      { id: "a", status: "unchanged" },
      { id: "b", status: "unchanged" },
    ]);
    expect(w.fetched).toEqual(["a"]);
    expect(r.unchanged).toBe(2);
  });

  test("screen skips with its reason before any fetch and counts the exclusion", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    const r = await byRef(env, w, ids("a", "b"), {
      screen: (ref: PullRef) => (ref.externalId === "a" ? "not crawled" : null),
    });
    expect(r.verdicts).toEqual([
      { id: "a", status: "skipped", reason: "not crawled" },
      { id: "b", status: "indexed" },
    ]);
    expect(w.fetched).toEqual(["b"]);
    expect(r.excluded).toBe(1);
    expect(r.excludedReasons).toEqual([{ reason: "not crawled", count: 1 }]);
  });

  test("a duplicate id answers skipped and is fetched once", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const r = await byRef(env, w, ids("a", "a"));
    expect(r.verdicts).toEqual([
      { id: "a", status: "indexed" },
      { id: "a", status: "skipped", reason: "duplicate id" },
    ]);
    expect(w.fetched).toEqual(["a"]);
  });

  test("fetch failures: transient answers retry, the record's own fault error; both quarantine", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    w.failing.set("a", "throttled");
    w.failing.set("b", "denied");
    const r = await byRef(env, w, ids("a", "b", "c"));
    expect(r.status).toBe("ok");
    expect(r.verdicts).toEqual([
      { id: "a", status: "retry", reason: "source read failed (throttled)" },
      { id: "b", status: "error", reason: "source read failed (denied)" },
      { id: "c", status: "indexed" },
    ]);
    const q = await quarantineRows(sql, env);
    expect(q.map((x) => x.external_id).sort()).toEqual(["a", "b"]);
  });

  test("a load throw quarantines and answers error, or loadVerdict's answer", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    const poison: Loader<Doc> = withSession(env, {
      async load(doc, ctx, h) {
        if (doc.externalId === "a") throw new Error("contention");
        return env.loader.open(RUN).load(doc, ctx, h);
      },
    });
    const r1 = await byRef(env, w, ids("a", "b"), { loader: poison });
    expect(r1.verdicts).toEqual([
      { id: "a", status: "error", reason: "load failed" },
      { id: "b", status: "indexed" },
    ]);
    const r2 = await byRef(env, w, ids("a"), {
      loader: poison,
      loadVerdict: () => ({ status: "retry", reason: "write contention" }),
    });
    expect(r2.verdicts).toEqual([{ id: "a", status: "retry", reason: "write contention" }]);
  });

  test("a throwing or malformed loadVerdict falls back to the default and says so", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const loader = withSession(env, {
      async load() {
        throw new Error("bad body");
      },
    });
    const failed = {
      id: "a",
      status: "error",
      reason: "load failed (loadVerdict failed)",
    } as const;
    const r1 = await byRef(env, w, ids("a"), {
      loader,
      loadVerdict: () => {
        throw new Error("hook broke");
      },
    });
    expect(r1.verdicts).toEqual([failed]);
    const r2 = await byRef(env, w, ids("a"), {
      loader,
      loadVerdict: () => ({ status: "maybe", reason: "" }) as never,
    });
    expect(r2.verdicts).toEqual([failed]);
  });

  test("a load throw that is the deployment's fault answers retry by default", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    const loader = withSession(env, {
      async load(doc) {
        if (doc.externalId === "a")
          throw Object.assign(new Error("relation does not exist"), { code: "42P01" });
        throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
      },
    });
    const r = await byRef(env, w, ids("a", "b"), { loader });
    expect(r.verdicts).toEqual([
      { id: "a", status: "retry", reason: "database error (SQLSTATE 42P01)" },
      { id: "b", status: "retry", reason: "lost the database connection" },
    ]);
  });

  test("a rewrite after a quarantine resolves the pending row", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    w.failing.set("a", "transient");
    await byRef(env, w, ids("a"));
    w.failing.clear();
    const r = await byRef(env, w, ids("a"));
    expect(r.verdicts).toEqual([{ id: "a", status: "indexed" }]);
    expect(r.resolved).toBe(1);
  });

  test("a screen throw fails the run before any fetch: every verdict retry, the row names screen", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const r = await byRef(env, w, ids("a"), {
      screen: () => {
        throw new Error("parent lookup failed");
      },
    });
    expect(r.status).toBe("failed");
    expect(r.failure?.kind).toBe("list");
    expect(r.verdicts).toEqual([
      { id: "a", status: "retry", reason: "run failed before this record settled (screen)" },
    ]);
    expect(w.fetched).toEqual([]);
    expect(String((await runRows(sql, env))[0]?.reason)).toContain(
      "list failed: ingestRefs: screen threw",
    );
  });

  test("a screen throw: refs screened before it retry too, duplicates keep skipped", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    const r = await byRef(env, w, ids("a", "b", "a"), {
      screen: (ref: PullRef) => {
        if (ref.externalId === "a") return "not crawled";
        throw new Error("parent lookup failed");
      },
    });
    expect(r.status).toBe("failed");
    const stop = "run failed before this record settled (screen)";
    expect(r.verdicts).toEqual([
      { id: "a", status: "retry", reason: stop },
      { id: "b", status: "retry", reason: stop },
      { id: "a", status: "skipped", reason: "duplicate id" },
    ]);
    expect(w.fetched).toEqual([]);
  });

  async function quotaRun(threshold: number) {
    const env = await fresh();
    const w = world({ a: "1", q: "1", s: "1", z: "1" });
    await byRef(env, w, ids("s"));
    class QuotaError extends Error {}
    const loader = withSession(env, {
      async load(doc, ctx, h) {
        if (doc.externalId === "q") throw new QuotaError("quota");
        return env.loader.open(RUN).load(doc, ctx, h);
      },
    });
    let hits = 0;
    const r = await byRef(
      env,
      w,
      [
        { externalId: "a" },
        { externalId: "q" },
        { externalId: "s", contentHash: "1" },
        { externalId: "z" },
      ],
      {
        loader,
        batchSize: 4,
        quota: {
          make: () => ({
            hit() {
              hits += 1;
            },
            clear() {},
            get count() {
              return hits;
            },
            get tripped() {
              return hits >= threshold;
            },
            check() {},
          }),
          isQuota: (e: unknown) => e instanceof QuotaError,
        },
      },
    );
    return { r, stored: await stored(env) };
  }

  test("a quota stop mid-batch: the tripping ref and those after it answer retry", async () => {
    const { r, stored: held } = await quotaRun(1);
    expect(r.status).toBe("failed");
    expect(r.failure?.kind).toBe("quota");
    const stop = "run failed before this record settled (quota)";
    expect(r.verdicts).toEqual([
      { id: "a", status: "indexed" },
      { id: "q", status: "retry", reason: "quota" },
      { id: "s", status: "retry", reason: stop },
      { id: "z", status: "retry", reason: stop },
    ]);
    expect(held).toEqual({ a: "1", s: "1" });
  });

  test("a quota error under the breaker's threshold answers retry and the run goes on", async () => {
    const { r, stored: held } = await quotaRun(2);
    expect(r.status).toBe("ok");
    expect(r.verdicts).toEqual([
      { id: "a", status: "indexed" },
      { id: "q", status: "retry", reason: "quota" },
      { id: "s", status: "unchanged" },
      { id: "z", status: "indexed" },
    ]);
    expect(held).toEqual({ a: "1", s: "1", z: "1" });
  });

  test("a ref skipped on its hash in a committed batch stays unchanged when a later batch fails", async () => {
    const env = await fresh();
    const w = world({ s: "1", b: "1" });
    await byRef(env, w, ids("s"));
    const loader = withSession(env, {
      async existing(xs) {
        if (xs.includes("b")) throw new Error("read failed");
        return env.loader.open(RUN).existing(xs);
      },
    });
    const r = await byRef(env, w, [{ externalId: "s", contentHash: "1" }, { externalId: "b" }], {
      loader,
      batchSize: 1,
    });
    expect(r.status).toBe("failed");
    expect(r.verdicts).toEqual([
      { id: "s", status: "unchanged" },
      { id: "b", status: "retry", reason: "run failed before this record settled (batch)" },
    ]);
  });

  test("a doc for another id, or none, answers error and quarantines", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const connector: IngestConnector<PullRef, Doc> = {
      ...w.connector,
      async fetch(ref) {
        if (ref.externalId === "m") return { externalId: "other", contentHash: "1", body: "x" };
        if (ref.externalId === "n") return null as unknown as Doc;
        return w.connector.fetch(ref);
      },
    };
    const r = await byRef(env, w, ids("m", "n", "a"), { connector });
    expect(r.status).toBe("ok");
    expect(r.verdicts).toEqual([
      { id: "m", status: "error", reason: "source returned a different record" },
      { id: "n", status: "error", reason: "source returned a different record" },
      { id: "a", status: "indexed" },
    ]);
    expect((await quarantineRows(sql, env)).map((q) => q.external_id).sort()).toEqual(["m", "n"]);
  });

  test("an id containing NUL answers error, is counted excluded per occurrence, and the rest still run", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const r = await byRef(env, w, ids("x\u0000y", "a", "x\u0000y"));
    expect(r.status).toBe("ok");
    expect(r.verdicts).toEqual([
      { id: "x\u0000y", status: "error", reason: "invalid id" },
      { id: "a", status: "indexed" },
      { id: "x\u0000y", status: "error", reason: "invalid id" },
    ]);
    expect(w.fetched).toEqual(["a"]);
    expect(r.excludedReasons).toEqual([{ reason: "invalid id", count: 2 }]);
    const row = (await runRows(sql, env))[0];
    expect(Number(row?.listed)).toBe(3);
    expect(Number(row?.excluded)).toBe(2);
  });

  test("an async onFetchError that rejects changes nothing", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    w.failing.set("a", "transient");
    let called = 0;
    const r = await byRef(env, w, ids("a"), {
      onFetchError: async () => {
        called += 1;
        throw new Error("log sink down");
      },
    });
    expect(called).toBe(1);
    expect(r.verdicts).toEqual([
      { id: "a", status: "retry", reason: "source read failed (transient)" },
    ]);
  });

  test("a screen reason equal to the duplicate reason adds to its count; a NUL in one is replaced", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    const r = await byRef(env, w, ids("a", "b", "b", "c"), {
      screen: (ref: PullRef) =>
        ref.externalId === "a" ? "duplicate id" : ref.externalId === "c" ? "odd\u0000page" : null,
    });
    expect(r.status).toBe("ok");
    expect(r.verdicts).toEqual([
      { id: "a", status: "skipped", reason: "duplicate id" },
      { id: "b", status: "indexed" },
      { id: "b", status: "skipped", reason: "duplicate id" },
      { id: "c", status: "skipped", reason: "odd\uFFFDpage" },
    ]);
    expect(r.excludedReasons).toEqual([
      { reason: "duplicate id", count: 2 },
      { reason: "odd\uFFFDpage", count: 1 },
    ]);
  });

  test("a load throw with a retryable SQLSTATE answers retry by default", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const loader = withSession(env, {
      async load() {
        throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      },
    });
    const r = await byRef(env, w, ids("a"), { loader });
    expect(r.verdicts).toEqual([
      { id: "a", status: "retry", reason: "database error (SQLSTATE 40001)" },
    ]);
  });

  test("refuses bad input before any I/O", async () => {
    const env = await fresh();
    const w = world({});
    // @ts-expect-error: refs and docs together, which the types forbid and the run refuses.
    await expect(byRef(env, w, ids("a"), { docs: [] })).rejects.toThrow(/exactly one/);
    await expect(byRef(env, w, [{ externalId: "" }])).rejects.toThrow(/externalId/);
    await expect(
      byRef(env, w, ids("a"), { connector: { ...w.connector, surface: "other" } }),
    ).rejects.toThrow(/surface/);
    await expect(
      byRef(env, w, ids("a"), { loader: { ...env.loader, maxBatch: 1 } }),
    ).rejects.toThrow(/maxBatch/);
    let opened = 0;
    const counting: Loader<Doc> = {
      ...env.loader,
      open: (r) => {
        opened += 1;
        return env.loader.open(r);
      },
    };
    for (const batchSize of [0, 1.5, 10_001, Number.NaN])
      await expect(byRef(env, w, ids("a"), { loader: counting, batchSize })).rejects.toThrow(
        /batchSize/,
      );
    for (const fetchConcurrency of [0, 65, 2.5])
      await expect(byRef(env, w, ids("a"), { loader: counting, fetchConcurrency })).rejects.toThrow(
        /fetchConcurrency/,
      );
    expect(opened).toBe(0);
    expect(await runRows(sql, env)).toHaveLength(0);
  });
});

describe("ingestRefs by doc", () => {
  async function byDoc(env: Env, docs: Doc[]) {
    const lock = await env.acquire(JOB);
    try {
      return await ingestRefs<PullRef, Doc, unknown>(
        {
          job: JOB,
          mode: "incremental",
          docs,
          loader: env.loader,
          tx: main.transactor,
          runs: env.runs,
          quarantine: env.quarantine,
          lock,
          batchSize: 2,
        },
        env.deps,
      );
    } finally {
      await lock.release();
    }
  }
  const doc = (externalId: string, contentHash: string, body = "x"): Doc => ({
    externalId,
    contentHash,
    body,
  });

  test("a repeated id keeps the last doc, the newest", async () => {
    const env = await fresh();
    const r = await byDoc(env, [doc("a", "1"), doc("b", "1"), doc("a", "2")]);
    expect(r.verdicts).toEqual([
      { id: "a", status: "skipped", reason: "duplicate id" },
      { id: "b", status: "indexed" },
      { id: "a", status: "indexed" },
    ]);
    expect(await stored(env)).toEqual({ a: "2", b: "1" });
  });

  test("writes pushed docs, skips held hashes without loading, quarantines a bad one", async () => {
    const env = await fresh();
    const r1 = await byDoc(env, [doc("a", "1"), doc("b", "1")]);
    expect(r1.verdicts.map((v) => v.status)).toEqual(["indexed", "indexed"]);
    const r2 = await byDoc(env, [doc("a", "1"), doc("b", "2"), doc("c", "1", "poison")]);
    expect(r2.verdicts).toEqual([
      { id: "a", status: "unchanged" },
      { id: "b", status: "indexed" },
      { id: "c", status: "error", reason: "load failed" },
    ]);
    expect(await stored(env)).toEqual({ a: "1", b: "2" });
    expect((await quarantineRows(sql, env)).map((q) => q.external_id)).toEqual(["c"]);
  });
});
