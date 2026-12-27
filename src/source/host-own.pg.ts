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
} from "../runner/fixtures.pg-support.ts";
import type { OwnLoadContext } from "../runner/index.ts";
import { quarantineTable } from "../runs/index.ts";
import {
  type Connector,
  type ConnectorRef,
  type ListingPolicy,
  type OwnLoader,
  type OwnLoaderSession,
  opaque,
  outageBreaker,
} from "./connector.ts";
import { type ConnectorRunArgs, planConnector, runConnector } from "./host.ts";
import { type IngestRefsArgs, ingestRefs } from "./ingest.ts";

// Own-commit loads against a real server: a document is `PARTS` rows, each
// written in a transaction of its own, with the hash cleared first and
// stored last.

let main: TestTransactor;
let sql: Sql;
const { schema, dropAll } = schemaFactory("rs_own");
const held: RunLock[] = [];
const PARTS = 3;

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
}

/** A sorted in-memory source; the cursor is the last id. `dup` lists every id twice. */
function world(init: Record<string, string>, opts: { dup?: boolean; hashOnRef?: boolean } = {}) {
  const items = new Map(Object.entries(init));
  const fetched: string[] = [];
  const failing = new Set<string>();
  const connector: Connector<ConnectorRef, Doc> = {
    surface: "mem",
    capabilities: { incremental: true, canBeComplete: true },
    hashRule: opaque("version"),
    cursorOf: (ref) => ref.cursor,
    async list(cursor) {
      const after = typeof cursor === "string" ? cursor : "";
      const refs = [...items.keys()]
        .sort()
        .filter((id) => id > after)
        .flatMap((id) => (opts.dup ? [id, id] : [id]))
        .map((id) => ({
          externalId: id,
          cursor: id,
          ...(opts.hashOnRef === false ? {} : { contentHash: items.get(id) as string }),
        }));
      return {
        refs,
        complete: after === "" ? true : { complete: false as const, reason: "from a cursor" },
      };
    },
    async fetch(ref) {
      fetched.push(ref.externalId);
      if (failing.has(ref.externalId)) throw new Error(`boom ${ref.externalId}`);
      return { externalId: ref.externalId, contentHash: items.get(ref.externalId) as string };
    },
  };
  return { items, fetched, failing, connector };
}

interface Env extends RunnerEnv {
  T: string;
  loads: string[];
  settled: { committed: boolean; ids: readonly string[] }[];
  /** Called before each of a load's commits (0 clears the hash, PARTS + 1 stores it). */
  before: (id: string, commit: number) => void | Promise<void>;
  loader: OwnLoader<Doc>;
}

async function fresh(): Promise<Env> {
  const base = await runnerEnv(main.transactor, schema(), held);
  const T = `"${base.sc}".own_docs`;
  await sql.unsafe(`CREATE TABLE ${T} (id text PRIMARY KEY, hash text)`);
  await sql.unsafe(
    `CREATE TABLE "${base.sc}".own_parts (id text, part int, version text, PRIMARY KEY (id, part))`,
  );
  const env: Env = {
    ...base,
    T,
    loads: [],
    settled: [],
    before: () => {},
    loader: undefined as unknown as OwnLoader<Doc>,
  };
  const commit = async (
    ctx: OwnLoadContext,
    id: string,
    n: number,
    stmt: string,
    params: unknown[],
  ): Promise<void> => {
    await env.before(id, n);
    await main.transactor.begin(async (t) => {
      await t.unsafe(stmt, params);
      await ctx.ensureExclusive();
    });
  };
  const session: OwnLoaderSession<Doc> = {
    async existing(ids) {
      const rows = await sql.unsafe<{ id: string; hash: string | null }>(
        `SELECT id, hash FROM ${T} WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
        [JSON.stringify(ids)],
      );
      return new Map(rows.map((r) => [r.id, r.hash]));
    },
    async load(doc, ctx) {
      env.loads.push(doc.externalId);
      const { externalId: id, contentHash: v } = doc;
      const up = `INSERT INTO ${T} (id, hash) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET hash = $2`;
      await commit(ctx, id, 0, up, [id, null]);
      for (let p = 0; p < PARTS; p++) {
        await commit(
          ctx,
          id,
          p + 1,
          `INSERT INTO "${env.sc}".own_parts (id, part, version) VALUES ($1, $2, $3)
           ON CONFLICT (id, part) DO UPDATE SET version = $3`,
          [id, p, v],
        );
      }
      await commit(ctx, id, PARTS + 1, up, [id, v]);
    },
    settled: (s) => {
      env.settled.push(s);
    },
  };
  env.loader = {
    surface: "mem",
    commit: "own",
    open: () => session,
    async held() {
      const rows = await sql.unsafe<{ id: string }>(`SELECT id FROM ${T}`);
      return rows.map((r) => ({ nativeId: r.id, missingSince: null, weight: PARTS }));
    },
    async applyArchival(d, ctx) {
      return main.transactor.begin(async (t) => {
        await t.unsafe(
          `DELETE FROM ${T} WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
          [JSON.stringify(d.archive)],
        );
        await ctx.ensureExclusive();
        return { archived: d.archive.length, parked: 0, unparked: 0 };
      });
    },
  };
  return env;
}

const keep: ListingPolicy = { archival: { graceMs: 0, wouldRefuse: () => false } };

async function run(
  env: Env,
  connector: Connector<ConnectorRef, Doc>,
  over: Partial<ConnectorRunArgs<ConnectorRef, Doc, unknown>> = {},
  gate?: (real: () => Promise<void>) => Promise<void>,
) {
  const lock = await env.acquire("alpha-sync");
  try {
    return await runConnector(
      {
        job: "alpha-sync",
        mode: "incremental",
        connector,
        loader: env.loader,
        tx: main.transactor,
        runs: env.runs,
        quarantine: env.quarantine,
        cursors: env.cursors,
        lock:
          gate === undefined
            ? lock
            : { ...lock, ensureExclusive: () => gate(() => lock.ensureExclusive()) },
        batchSize: 10,
        fetchConcurrency: 1,
        ...over,
      },
      env.deps,
    );
  } finally {
    await lock.release();
  }
}

const hashes = async (env: Env): Promise<Record<string, string | null>> =>
  Object.fromEntries(
    (
      await sql.unsafe<{ id: string; hash: string | null }>(
        `SELECT id, hash FROM ${env.T} ORDER BY id`,
      )
    ).map((r) => [r.id, r.hash]),
  );
const versions = async (env: Env, id: string): Promise<string[]> =>
  (
    await sql.unsafe<{ version: string }>(
      `SELECT version FROM "${env.sc}".own_parts WHERE id = $1 ORDER BY part`,
      [id],
    )
  ).map((r) => r.version);
const pendingIds = async (env: Env): Promise<unknown[]> =>
  (await quarantineRows(sql, env)).filter((r) => r.status === "pending").map((r) => r.external_id);

describe("own-commit loads", () => {
  test("load records, move the cursor, archive by weight, and skip on the next run", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    const r = await run(env, w.connector, { batchSize: 2 });
    expect(r).toMatchObject({ status: "ok", listed: 3, fetched: 3, written: 3, unchanged: 0 });
    expect(await hashes(env)).toEqual({ a: "1", b: "1", c: "1" });
    expect(await versions(env, "a")).toEqual(["1", "1", "1"]);
    expect(await cursorOf(sql, env)).toBe("c");
    expect(env.settled).toEqual(["a", "b", "c"].map((id) => ({ committed: true, ids: [id] })));

    w.items.delete("b");
    const again = await run(env, w.connector, { listMode: "sweep", policy: keep });
    expect(again).toMatchObject({ status: "ok", unchanged: 2, written: 0, fetched: 0 });
    expect(again.decision).toMatchObject({ planned: PARTS, held: 3 * PARTS });
    expect(await hashes(env)).toEqual({ a: "1", c: "1" });
  });

  test("an unchanged doc only the fetch can tell is not loaded", async () => {
    const env = await fresh();
    const w = world({ a: "1" }, { hashOnRef: false });
    await run(env, w.connector, { listMode: "sweep" });
    const r = await run(env, w.connector, { listMode: "sweep" });
    expect(r).toMatchObject({ status: "ok", fetched: 1, unchanged: 1, written: 0 });
    expect(env.loads).toEqual(["a"]);
  });

  test.each([0, 1, 2, 3, 4])(
    "a load that dies at commit %i quarantines and the next run repairs it, even if the source went back",
    async (k) => {
      const env = await fresh();
      const w = world({ a: "1" });
      await run(env, w.connector, { listMode: "sweep" });
      w.items.set("a", "2");
      env.before = (_id, n) => {
        if (n === k) throw new Error("load died");
      };
      const r = await run(env, w.connector, { listMode: "sweep" });
      expect(r).toMatchObject({ status: "ok", quarantined: 1, written: 0 });
      expect(await pendingIds(env)).toEqual(["a"]);
      expect(env.settled.at(-1)).toEqual({ committed: false, ids: ["a"] });
      // Before its first commit nothing changed; after it, neither hash is there to match.
      expect(await hashes(env)).toEqual({ a: k === 0 ? "1" : null });

      env.before = () => {};
      w.items.set("a", "1");
      const back = await run(env, w.connector, { listMode: "sweep" });
      expect(back).toMatchObject({ status: "ok", quarantined: 0, resolved: 1 });
      expect(await versions(env, "a")).toEqual(["1", "1", "1"]);
      expect(await pendingIds(env)).toEqual([]);
    },
  );

  test("a lock refused at any gate ends the run lost-lock: no hash stored, nothing quarantined", async () => {
    // The load gates its PARTS + 2 commits; the runner's bookkeeping gates after them.
    const own = PARTS + 2;
    for (let n = 1; n <= own + 1; n++) {
      const env = await fresh();
      const w = world({ a: "1", b: "1" });
      let calls = 0;
      env.before = (_id, c) => {
        if (c === 0) calls = 0;
      };
      const r = await run(env, w.connector, {}, async (real) => {
        calls += 1;
        if (env.loads.length > 0 && calls >= n) throw new Error("lock gone");
        await real();
      });
      expect(r.failure?.kind).toBe("lost-lock");
      expect(env.loads).toEqual(["a"]);
      expect((await hashes(env)).a ?? null).toBe(n > own ? "1" : null);
      expect(await quarantineRows(sql, env)).toEqual([]);
      expect(await cursorOf(sql, env)).toBeUndefined();
    }
  });

  test("a refusal the load swallows still ends the run", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    let refuse = false;
    const loader: OwnLoader<Doc> = {
      ...env.loader,
      open: (r) => ({
        ...env.loader.open(r),
        async load(doc, ctx) {
          env.loads.push(doc.externalId);
          refuse = true;
          await ctx.ensureExclusive().catch(() => {});
        },
      }),
    };
    const r = await run(env, w.connector, { loader }, async (real) => {
      if (refuse) throw new Error("lock gone");
      await real();
    });
    expect(r.failure?.kind).toBe("lost-lock");
    expect(r.written).toBe(0);
    expect(env.loads).toEqual(["a"]);
  });

  test("the cursor waits for a slow earlier record while later ones finish", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1", d: "1" });
    let release = (): void => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    let seen: unknown = "unread";
    env.before = async (id, n) => {
      if (id === "b" && n === 1) await slow;
      if (id === "d" && n === PARTS + 1) {
        // c has finished by now; only a is ahead of the slow b.
        seen = await cursorOf(sql, env);
        release();
      }
    };
    const r = await run(env, w.connector, { fetchConcurrency: 2 });
    expect(r).toMatchObject({ status: "ok", written: 4 });
    expect(seen).toBe("a");
    expect(await cursorOf(sql, env)).toBe("d");
  });

  test("a failed record's quarantine row lands with the cursor that passes it", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    w.failing.add("b");
    const r = await run(env, w.connector);
    expect(r).toMatchObject({ status: "ok", written: 2, quarantined: 1 });
    expect(await pendingIds(env)).toEqual(["b"]);
    expect(await cursorOf(sql, env)).toBe("c");
  });

  test("bookkeeping that fails ends the run and no later cursor passes the record", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1", d: "1" });
    w.failing.add("b");
    await sql.unsafe(`ALTER TABLE ${env.Q} ADD CONSTRAINT no_b CHECK (external_id <> 'b')`);
    const r = await run(env, w.connector, { fetchConcurrency: 3 });
    expect(r.failure?.kind).toBe("batch");
    // Whether a had finished first is a race; b's place is never passed.
    expect([undefined, "a"]).toContain((await cursorOf(sql, env)) as string | undefined);

    await sql.unsafe(`ALTER TABLE ${env.Q} DROP CONSTRAINT no_b`);
    w.failing.clear();
    const again = await run(env, w.connector);
    expect(again).toMatchObject({ status: "ok", quarantined: 0 });
    expect(await hashes(env)).toEqual({ a: "1", b: "1", c: "1", d: "1" });
  });

  test("a quarantine row that cannot be written ends the run before the cursor passes it", async () => {
    const env = await fresh();
    // An id so long that neither the payload nor its truncated fallback fits the cap.
    const long = `b${"x".repeat(1_100)}`;
    const w = world({ a: "1", [long]: "1", c: "1" });
    w.failing.add(long);
    const quarantine = quarantineTable({
      table: { schema: env.sc },
      maxPayloadBytes: 1_024,
      maxReasonChars: 500,
    });
    const r = await run(env, w.connector, { quarantine });
    expect(r.failure?.kind).toBe("batch");
    expect(await cursorOf(sql, env)).toBe("a");
    expect(await quarantineRows(sql, env)).toEqual([]);

    w.failing.clear();
    const again = await run(env, w.connector, { quarantine });
    expect(again).toMatchObject({ status: "ok", written: 2 });
    expect(await cursorOf(sql, env)).toBe("c");
  });

  test("a repeated id is never loaded twice at once, and counts as a duplicate", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" }, { dup: true });
    for (const batchSize of [10, 1]) {
      env.loads.length = 0;
      w.items.set("a", `v${batchSize}`);
      const r = await run(env, w.connector, { listMode: "sweep", fetchConcurrency: 4, batchSize });
      expect(r.status).toBe("ok");
      expect(r.listed).toBe(4);
      expect(r.quarantined).toBe(2);
      expect(env.loads.filter((id) => id === "a")).toEqual(["a"]);
      expect(await quarantineRows(sql, env)).toEqual([]);
    }
  });

  test("a tripped outage breaker holds the cursor and skips listing safety", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1", d: "1" });
    for (const id of ["b", "c"]) w.failing.add(id);
    const r = await run(env, w.connector, { outage: outageBreaker({ limit: 2 }), policy: keep });
    expect(r.failure?.kind).toBe("before-settle");
    expect(w.fetched).toEqual(["a", "b", "c"]);
    expect(await cursorOf(sql, env)).toBe("b");
    expect(r.decision).toBeUndefined();
  });

  test("a quota trip keeps the tripping record's row and starts no other", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    env.before = (id) => {
      if (id !== "a") throw new Error("429");
    };
    let hits = 0;
    const r = await run(env, w.connector, {
      quota: {
        make: () => ({
          hit: () => {
            hits += 1;
          },
          clear: () => {
            hits = 0;
          },
          check: () => {},
          get tripped() {
            return hits >= 1;
          },
          get count() {
            return hits;
          },
        }),
        isQuota: (err) => String(err).includes("429"),
      },
    });
    expect(r.failure).toEqual({ kind: "quota", count: 1, externalId: "b" });
    expect(env.loads).toEqual(["a", "b"]);
    expect(await pendingIds(env)).toEqual(["b"]);
    expect(await cursorOf(sql, env)).toBe("b");
  });

  test("a skipped record resolves the row an earlier run left", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    w.failing.add("a");
    await run(env, w.connector, { listMode: "sweep" });
    expect(await pendingIds(env)).toEqual(["a"]);
    await sql.unsafe(`INSERT INTO ${env.T} (id, hash) VALUES ('a', '1')`);
    const r = await run(env, w.connector, { listMode: "sweep" });
    expect(r).toMatchObject({ unchanged: 1, resolved: 1, fetched: 0 });
    expect(await pendingIds(env)).toEqual([]);
  });

  test("a plan opens an own-commit loader and writes nothing", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const loader: OwnLoader<Doc> = {
      ...env.loader,
      open: (r) => ({
        ...env.loader.open(r),
        planLoad: async (d) => `would write ${d.externalId}`,
      }),
    };
    const p = await planConnector({
      job: "alpha-sync",
      connector: w.connector,
      loader,
      tx: main.transactor,
      cursors: env.cursors,
      batchSize: 10,
      fetchConcurrency: 1,
      now: Date.now,
    });
    expect(p.pull.items).toEqual([{ externalId: "a", action: "new", detail: "would write a" }]);
    expect(await hashes(env)).toEqual({});
  });

  test("ingestRefs refuses one", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const lock = await env.acquire("alpha-sync");
    const args = {
      job: "alpha-sync",
      mode: "incremental",
      refs: [{ externalId: "a", cursor: "a" }],
      connector: w.connector,
      loader: env.loader,
      tx: main.transactor,
      runs: env.runs,
      quarantine: env.quarantine,
      lock,
      batchSize: 1,
    } as unknown as IngestRefsArgs<ConnectorRef, Doc, unknown>;
    await expect(ingestRefs(args, env.deps)).rejects.toThrow('must be "batch"');
  });
});
