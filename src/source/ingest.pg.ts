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

  test("a screen throw fails the run before any fetch: every verdict retry", async () => {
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
      { id: "a", status: "retry", reason: "run failed before this record settled (list)" },
    ]);
    expect(w.fetched).toEqual([]);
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
