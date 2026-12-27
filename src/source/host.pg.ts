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
import type { PullDeps, RunnerEvent } from "../runner/index.ts";
import {
  type Connector,
  type ConnectorRef,
  type FailureKind,
  type ListingPolicy,
  type Loader,
  type LoaderSession,
  opaque,
  outageBreaker,
} from "./connector.ts";
import {
  type ConnectorRunArgs,
  ListingRefusedError,
  OutageStoppedError,
  planConnector,
  runConnector,
} from "./host.ts";

// The connector host against a real server: a synthetic connector over an
// in-memory world and a loader over a table of the case's own schema.

let main: TestTransactor;
let sql: Sql;
const { schema, dropAll } = schemaFactory("rs_host");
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

/**
 * A sorted in-memory source: cursor = the last id; a listing from one is
 * incremental. `opts.nextCursor`, when set, rides on every listing.
 */
function world(init: Record<string, string>) {
  const items = new Map(Object.entries(init));
  const fetched: string[] = [];
  const failing = new Map<string, FailureKind>();
  const gone: string[] = [];
  const opts: { nextCursor?: string } = {};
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
        .map((id) => ({ externalId: id, contentHash: items.get(id) as string, cursor: id }));
      return {
        refs,
        ...(gone.length > 0 ? { gone: [...gone] } : {}),
        ...(opts.nextCursor === undefined ? {} : { nextCursor: opts.nextCursor }),
        complete: after === "" ? true : { complete: false as const, reason: "from a cursor" },
      };
    },
    async fetch(ref) {
      fetched.push(ref.externalId);
      const kind = failing.get(ref.externalId);
      if (kind !== undefined) throw Object.assign(new Error(`boom ${ref.externalId}`), { kind });
      const v = items.get(ref.externalId);
      if (v === undefined) throw Object.assign(new Error("gone"), { kind: "gone" });
      return { externalId: ref.externalId, contentHash: v, body: `body of ${ref.externalId}` };
    },
    classify: (err) => (err as { kind?: FailureKind }).kind ?? "transient",
    async refOf(id) {
      return items.has(id)
        ? { externalId: id, contentHash: items.get(id) as string, cursor: id }
        : null;
    },
    async confirm(id) {
      return items.has(id) ? "present" : "gone";
    },
  };
  return { items, fetched, failing, gone, opts, connector };
}

interface Env extends RunnerEnv {
  T: string;
  settled: { committed: boolean; ids: readonly string[] }[];
  loader: Loader<Doc>;
}

async function fresh(): Promise<Env> {
  const env = await runnerEnv(main.transactor, schema(), held);
  const T = `"${env.sc}".host_docs`;
  await sql.unsafe(
    `CREATE TABLE ${T} (external_id text PRIMARY KEY, content_hash text, archived boolean NOT NULL DEFAULT false)`,
  );
  const settled: Env["settled"] = [];
  const loader: Loader<Doc> = {
    surface: "mem",
    commit: "batch",
    open: () => ({
      async existing(ids) {
        const rows = await sql.unsafe<{ external_id: string; content_hash: string }>(
          `SELECT external_id, content_hash FROM ${T} WHERE NOT archived AND external_id IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
          [JSON.stringify(ids)],
        );
        return new Map(rows.map((r) => [r.external_id, r.content_hash]));
      },
      async load(doc, _ctx, h) {
        await h.sql.unsafe(
          `INSERT INTO ${T} (external_id, content_hash) VALUES ($1, $2)
           ON CONFLICT (external_id) DO UPDATE SET content_hash = $2, archived = false`,
          [doc.externalId, doc.contentHash],
        );
      },
      settled: (s) => {
        settled.push(s);
      },
    }),
    async held() {
      const rows = await sql.unsafe<{ external_id: string }>(
        `SELECT external_id FROM ${T} WHERE NOT archived ORDER BY external_id`,
      );
      return rows.map((r) => ({ nativeId: r.external_id, missingSince: null }));
    },
    async applyArchival(d, ctx) {
      const ids = [...d.archive, ...d.gone];
      return main.transactor.begin(async (t) => {
        await t.unsafe(
          `UPDATE ${T} SET archived = true WHERE external_id IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
          [JSON.stringify(ids)],
        );
        await ctx.ensureExclusive();
        return { archived: ids.length, parked: 0, unparked: 0 };
      });
    },
  };
  return { ...env, T, settled, loader };
}

const keep: ListingPolicy = { archival: { graceMs: 0, wouldRefuse: () => false } };

/** `env.loader` with its session's methods replaced by `over`. */
function withSession(env: Env, over: Partial<LoaderSession<Doc>>): Loader<Doc> {
  return { ...env.loader, open: (r) => ({ ...env.loader.open(r), ...over }) };
}

async function run(
  env: Env,
  connector: Connector<ConnectorRef, Doc>,
  over: Partial<ConnectorRunArgs<ConnectorRef, Doc, unknown>> = {},
  deps: PullDeps = env.deps,
) {
  const lock = await env.acquire("alpha-sync");
  try {
    return await runConnector(
      {
        job: "alpha-sync",
        mode: "incremental",
        connector,
        loader: env.loader,
        policy: keep,
        tx: main.transactor,
        runs: env.runs,
        quarantine: env.quarantine,
        cursors: env.cursors,
        lock,
        batchSize: 2,
        fetchConcurrency: 1,
        ...over,
      },
      deps,
    );
  } finally {
    await lock.release();
  }
}

const live = async (env: Env) =>
  (
    await sql.unsafe<{ external_id: string }>(
      `SELECT external_id FROM ${env.T} WHERE NOT archived ORDER BY external_id`,
    )
  ).map((r) => r.external_id);

describe("runConnector", () => {
  test("loads, stores the cursor, settles each batch, archives what a complete listing dropped", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    const first = await run(env, w.connector);
    expect(first).toMatchObject({ status: "ok", written: 3, complete: true, redriven: 0 });
    expect(await cursorOf(sql, env)).toBe("c");
    expect(env.settled).toEqual([
      { committed: true, ids: ["a", "b"] },
      { committed: true, ids: ["c"] },
    ]);
    w.items.delete("c");
    // A sweep lists from no cursor: complete, so c's absence archives it. It stores no cursor.
    const sweep = await run(env, w.connector, { listMode: "sweep" });
    expect(sweep).toMatchObject({ status: "ok", unchanged: 2, applied: { archived: 1 } });
    expect(await live(env)).toEqual(["a", "b"]);
    expect(await cursorOf(sql, env)).toBe("c");
    // Nor a sweep's empty listing's nextCursor.
    w.items.clear();
    w.opts.nextCursor = "zz";
    const empty = await run(env, w.connector, { listMode: "sweep", policy: undefined });
    expect(empty.status).toBe("ok");
    expect(await cursorOf(sql, env)).toBe("c");
  });

  test("settled hears each batch: committed or not, only ids loaded or claimed", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    // b is claimed by a repoint; c's load throws (quarantined); a repoint answering false claims nothing.
    const loader = withSession(env, {
      tryRepoint: async (doc) => doc.externalId === "b",
      load: async (doc, ctx, h) => {
        if (doc.externalId === "c") throw new Error("bad c");
        await env.loader.open({} as never).load(doc, ctx, h);
      },
    });
    const r = await run(env, w.connector, { loader, batchSize: 3 });
    expect(r).toMatchObject({ status: "ok", written: 1, repointed: 1, quarantined: 1 });
    expect(env.settled).toEqual([{ committed: true, ids: ["a", "b"] }]);

    // A cursor that throws inside the batch transaction rolls the batch back.
    const env2 = await fresh();
    const w2 = world({ a: "1", b: "1" });
    const rolled = await run(env2, {
      ...w2.connector,
      cursorOf: () => {
        throw new Error("no cursor");
      },
    });
    expect(rolled.status).toBe("failed");
    expect(env2.settled).toEqual([{ committed: false, ids: ["a", "b"] }]);
  });

  test("a throwing or rejecting settled hides no batch event from the app", async () => {
    for (const settled of [
      () => {
        throw new Error("settled threw");
      },
      () => Promise.reject(new Error("settled rejected")),
    ]) {
      const env = await fresh();
      const w = world({ a: "1", b: "1", c: "1" });
      const heard: RunnerEvent[] = [];
      const r = await run(
        env,
        w.connector,
        { loader: withSession(env, { settled }) },
        { ...env.deps, onEvent: (e) => heard.push(e) },
      );
      expect(r).toMatchObject({ status: "ok", written: 3 });
      expect(heard.filter((e) => e.type === "runner.batch_committed").length).toBe(2);
    }
  });

  test("an incremental listing archives nothing by absence, but archives what the source says is gone", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    await run(env, w.connector);
    w.items.set("c", "1");
    w.items.delete("a");
    w.gone.push("a");
    const next = await run(env, w.connector);
    expect(next.decision?.incomplete).toBe("from a cursor");
    expect(next.applied).toEqual({ archived: 1, parked: 0, unparked: 0 });
    expect(await live(env)).toEqual(["b", "c"]);
  });

  test("a brake refusal still archives evidence gone, and its error says so", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1", d: "1" });
    await run(env, w.connector);
    w.items.delete("a");
    w.items.delete("b");
    w.items.delete("d");
    w.gone.push("d");
    const r = await run(env, w.connector, {
      listMode: "sweep",
      policy: { archival: { graceMs: 0, wouldRefuse: ({ planned }) => planned > 1 } },
    });
    expect(r.status).toBe("failed");
    expect(r.decision?.refused).toMatchObject({ reason: "brake" });
    expect(r.applied).toEqual({ archived: 1, parked: 0, unparked: 0 });
    expect(await live(env)).toEqual(["a", "b", "c"]);
    const err = (r.failure as { error?: unknown }).error;
    expect(err).toBeInstanceOf(ListingRefusedError);
    expect(String((err as Error).message)).toContain(
      "archived 1 ids the source reported gone; refused the rest",
    );
  });

  test("a refused pass fails the run by default, or notes it", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    await run(env, w.connector);
    w.items.delete("a");
    w.items.delete("b");
    const brake: ListingPolicy = {
      archival: { graceMs: 0, wouldRefuse: ({ planned }) => planned > 1 },
    };
    const failed = await run(env, w.connector, { listMode: "sweep", policy: brake });
    expect(failed.status).toBe("failed");
    expect(failed.failure?.kind).toBe("before-settle");
    expect(failed.decision?.refused).toEqual({ reason: "brake", planned: 2, held: 3 });
    expect(String((failed.failure as { error?: unknown }).error)).toContain("nothing was archived");
    const noted = await run(env, w.connector, {
      listMode: "sweep",
      policy: { ...brake, onRefused: "note" },
    });
    expect(noted.status).toBe("ok");
    expect(await live(env)).toEqual(["a", "b", "c"]);
    const forced = await run(env, w.connector, {
      listMode: "sweep",
      policy: { ...brake, override: { flag: "force", given: true } },
    });
    expect(forced).toMatchObject({ status: "ok", applied: { archived: 2 } });
    expect(await live(env)).toEqual(["c"]);
  });

  test("re-drive retries a quarantined id behind the cursor without moving the cursor", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    w.failing.set("a", "transient");
    const first = await run(env, w.connector);
    expect(first).toMatchObject({ written: 1, quarantined: 1 });
    expect(await cursorOf(sql, env)).toBe("b");
    w.failing.clear();
    w.fetched.length = 0;
    // Re-drive rides along a listing with refs: c is new past the cursor.
    w.items.set("c", "1");
    const cursorsAsked: string[] = [];
    const again = await run(
      env,
      {
        ...w.connector,
        cursorOf: (ref) => {
          cursorsAsked.push(ref.externalId);
          return ref.cursor;
        },
      },
      { redrive: true, batchSize: 1 },
    );
    expect(again).toMatchObject({ status: "ok", written: 2, redriven: 1 });
    expect(w.fetched).toEqual(["a", "c"]);
    // a's own batch stored no cursor; c's did.
    expect(cursorsAsked).toEqual(["c"]);
    expect(await cursorOf(sql, env)).toBe("c");
    expect(await live(env)).toEqual(["a", "b", "c"]);
    expect((await quarantineRows(sql, env)).map((q) => [q.external_id, q.status])).toEqual([
      ["a", "resolved"],
    ]);
  });

  test("re-drive leaves an id the listing holds to the listing", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    w.failing.set("a", "transient");
    await run(env, w.connector);
    w.failing.clear();
    w.fetched.length = 0;
    const again = await run(env, w.connector, { listMode: "sweep", redrive: true });
    expect(again).toMatchObject({ status: "ok", written: 1, redriven: 0 });
    expect(w.fetched).toEqual(["a"]);
  });

  test("re-drive takes the oldest failures up to max", async () => {
    const env = await fresh();
    const w = world({ z: "1" });
    w.failing.set("z", "transient");
    await run(env, w.connector);
    w.items.delete("z");
    w.items.set("a", "1");
    w.failing.set("a", "transient");
    await Bun.sleep(5);
    await run(env, w.connector, { listMode: "sweep", policy: undefined });
    expect((await quarantineRows(sql, env)).map((q) => q.external_id)).toEqual(["a", "z"]);
    w.failing.clear();
    w.items.set("z", "1");
    w.items.set("zz", "1");
    w.fetched.length = 0;
    const r = await run(env, w.connector, { redrive: { max: 1 } });
    expect(r).toMatchObject({ status: "ok", redriven: 1 });
    expect(w.fetched).toEqual(["z", "zz"]);
  });

  test("re-drive skips an id refOf throws on, answers null for, or answers another id for", async () => {
    const env = await fresh();
    const w = world({ w: "1", x: "1", y: "1", z: "1" });
    for (const id of ["w", "x", "y", "z"]) w.failing.set(id, "transient");
    await run(env, w.connector);
    w.failing.clear();
    w.items.set("zz", "1");
    w.fetched.length = 0;
    const r = await run(
      env,
      {
        ...w.connector,
        async refOf(id) {
          if (id === "x") return null;
          if (id === "y") throw new Error("refOf failed");
          if (id === "z") return { externalId: "other", contentHash: "1", cursor: "other" };
          return { externalId: id, contentHash: "1", cursor: id };
        },
      },
      { redrive: true },
    );
    expect(r).toMatchObject({ status: "ok", redriven: 1, redriveSkipped: 3, written: 2 });
    expect(w.fetched).toEqual(["w", "zz"]);
    const pending = (await quarantineRows(sql, env)).filter((q) => q.status === "pending");
    expect(pending.map((q) => q.external_id)).toEqual(["x", "y", "z"]);
  });

  test("re-drive skips an empty listing, so its nextCursor lands", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    w.failing.set("a", "transient");
    await run(env, w.connector);
    w.failing.clear();
    w.fetched.length = 0;
    w.opts.nextCursor = "c";
    const r = await run(env, w.connector, { redrive: true });
    expect(r).toMatchObject({ status: "ok", redriven: 0 });
    expect(w.fetched).toEqual([]);
    expect(await cursorOf(sql, env)).toBe("c");
  });

  test("an outage breaker stops fetches across runs; listing safety is skipped and the run fails", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1", d: "1" });
    w.failing.set("a", "transient");
    w.failing.set("b", "throttled");
    const outage = outageBreaker({ limit: 2 });
    const heard: string[] = [];
    const r = await run(env, w.connector, {
      outage,
      onFetchError: (ref, _err, kind) =>
        heard.push(`${ref.externalId}:${kind}:${outage.state.stopped}`),
    });
    expect(heard).toEqual(["a:transient:false", "b:throttled:true"]);
    expect(r).toMatchObject({ status: "failed", quarantined: 4, written: 0 });
    expect(r.failure?.kind).toBe("before-settle");
    expect(r.outage).toMatchObject({ stopped: true, skipped: 2, trippedBy: "alpha-sync" });
    expect(w.fetched).toEqual(["a", "b"]);
    expect((await quarantineRows(sql, env)).length).toBe(4);
    expect((r.failure as { error?: unknown }).error).toBeInstanceOf(OutageStoppedError);
    // The cursor holds: nothing past the skipped refs is stored.
    expect(await cursorOf(sql, env)).toBeUndefined();
    // A later run sharing the breaker lists them again and asks for nothing; the app's hook decides the row.
    const later = await run(env, w.connector, {
      outage,
      onOutage: (_s, ctx) => ctx.reason("outage earlier in the run"),
    });
    expect(later.status).toBe("ok");
    expect(later.listed).toBe(4);
    expect(later.outage?.skipped).toBe(6);
    expect(w.fetched).toEqual(["a", "b"]);
    expect(await cursorOf(sql, env)).toBeUndefined();
  });

  test("re-driven fetches never feed the breaker: a head of ids that always fail can't trip it", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    for (const id of ["a", "b"]) w.failing.set(id, "transient");
    await run(env, w.connector);
    w.items.set("d", "1");
    w.fetched.length = 0;
    const outage = outageBreaker({ limit: 2 });
    const r = await run(env, w.connector, { redrive: true, outage });
    expect(r).toMatchObject({ status: "ok", redriven: 2 });
    expect(r.outage?.stopped).toBe(false);
    expect(w.fetched).toEqual(["a", "b", "d"]);
    expect(await live(env)).toEqual(["c", "d"]);
  });

  test("a tripped breaker skips listing safety: a listing that would archive archives nothing", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1", c: "1" });
    await run(env, w.connector);
    w.items.delete("b");
    const outage = outageBreaker({ limit: 1 });
    outage.outcome("beta-sync", "x", "exhausted");
    const r = await run(env, w.connector, { listMode: "sweep", outage });
    expect(r.status).toBe("failed");
    expect(r.decision).toBeUndefined();
    expect(r.applied).toBeUndefined();
    expect((r.failure as { error?: unknown }).error).toBeInstanceOf(OutageStoppedError);
    expect(await live(env)).toEqual(["a", "b", "c"]);
  });

  test("refuses a loader that does not fit before the connector lists", async () => {
    const env = await fresh();
    const w = world({});
    let lists = 0;
    const connector: Connector<ConnectorRef, Doc> = {
      ...w.connector,
      list: (c, m) => {
        lists += 1;
        return w.connector.list(c, m);
      },
    };
    await expect(
      run(env, connector, { loader: { ...env.loader, hashRule: opaque("other") } }),
    ).rejects.toThrow("hashRule");
    await expect(run(env, connector, { loader: { ...env.loader, maxBatch: 1 } })).rejects.toThrow(
      "maxBatch",
    );
    await expect(
      run(env, connector, { loader: { ...env.loader, surface: "other" } }),
    ).rejects.toThrow("surface");
    await expect(
      run(env, connector, { loader: { ...env.loader, commit: "each" } as never }),
    ).rejects.toThrow('loader.commit must be "batch" or "own"');
    const { held: _h, ...noHeld } = env.loader;
    await expect(run(env, connector, { loader: noHeld })).rejects.toThrow("held and applyArchival");
    const { confirm: _c, ...noConfirm } = connector;
    await expect(
      run(env, noConfirm as Connector<ConnectorRef, Doc>, { policy: { ...keep, confirm: true } }),
    ).rejects.toThrow("policy.confirm");
    await expect(
      run(env, { ...connector, refOf: undefined } as Connector<ConnectorRef, Doc>, {
        redrive: true,
      }),
    ).rejects.toThrow("refOf");
    expect(lists).toBe(0);
    // A loader naming the connector's own rule fits.
    const ok = await run(env, connector, {
      loader: { ...env.loader, hashRule: opaque("version") },
    });
    expect(ok.status).toBe("ok");
    expect(lists).toBe(1);
  });

  test("present may be any set-like (has, size, iterable); an array fails the run", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const ids = new Set(["x"]);
    const setLike: ReadonlySet<string> = {
      has: (id: string) => ids.has(id),
      get size() {
        return ids.size;
      },
      [Symbol.iterator]: () => ids[Symbol.iterator](),
    } as unknown as ReadonlySet<string>;
    const withPresent = (present: unknown) =>
      ({
        ...w.connector,
        list: async (c: unknown, m: "incremental" | "sweep") => ({
          ...(await w.connector.list(c, m)),
          present,
        }),
      }) as Connector<ConnectorRef, Doc>;
    expect((await run(env, withPresent(setLike))).status).toBe("ok");
    const r = await run(env, withPresent(["x"]));
    expect(r.failure?.kind).toBe("list");
  });

  test("a listing that does not say whether it is complete fails the run", async () => {
    const env = await fresh();
    const { connector } = world({ a: "1" });
    const vague = { ...connector, list: async () => ({ refs: [] }) } as unknown as Connector<
      ConnectorRef,
      Doc
    >;
    const r = await run(env, vague);
    expect(r.failure?.kind).toBe("list");
  });

  test("a complete listing from a connector that says it can't be complete fails the run", async () => {
    const env = await fresh();
    const { connector } = world({ a: "1" });
    const r = await run(env, {
      ...connector,
      capabilities: { incremental: true, canBeComplete: false },
    });
    expect(r.failure?.kind).toBe("list");
    expect(String((r.failure as { error?: unknown }).error)).toContain("canBeComplete");
  });
});

describe("planConnector", () => {
  test("the runner's plan and listing safety's arithmetic, writing nothing", async () => {
    const env = await fresh();
    const w = world({ a: "1", b: "1" });
    await run(env, w.connector);
    w.items.delete("a");
    w.items.set("c", "1");
    const plan = await planConnector({
      job: "alpha-sync",
      listMode: "sweep",
      connector: w.connector,
      loader: env.loader,
      policy: keep,
      tx: main.transactor,
      cursors: env.cursors,
      batchSize: 2,
      fetchConcurrency: 1,
      now: Date.now,
    });
    expect(plan.complete).toBe(true);
    expect(plan.pull.counts).toMatchObject({ new: 1, unchanged: 1 });
    expect(plan.decision?.apply.archive).toEqual(["a"]);
    expect(await live(env)).toEqual(["a", "b"]);
  });

  const plan = (env: Env, w: ReturnType<typeof world>, over: object = {}) =>
    planConnector({
      job: "alpha-sync",
      listMode: "sweep",
      connector: w.connector,
      loader: env.loader,
      policy: keep,
      tx: main.transactor,
      cursors: env.cursors,
      batchSize: 2,
      fetchConcurrency: 1,
      now: Date.now,
      ...over,
    });

  test("a sweep's plan would store no cursor, not even its nextCursor; the session sees the listing", async () => {
    const env = await fresh();
    const w = world({});
    w.opts.nextCursor = "zz";
    let seen: unknown = "never read";
    const loader: Loader<Doc> = {
      ...env.loader,
      open: (r) => ({
        ...env.loader.open(r),
        existing: async (ids) => {
          seen = r.listing;
          return env.loader.open(r).existing(ids);
        },
      }),
    };
    w.items.set("a", "1");
    const p = await plan(env, w, { loader });
    expect(p.pull.cursor.wouldStore).toBeUndefined();
    expect(seen).toMatchObject({ refs: [{ externalId: "a" }] });
    w.items.clear();
    const empty = await plan(env, w, { policy: undefined });
    expect(empty.pull.cursor.wouldStore).toBeUndefined();
    const incremental = await plan(env, w, { policy: undefined, listMode: "incremental" });
    expect(incremental.pull.cursor.wouldStore).toBe("zz");
  });

  test("refuses, before listing, a policy without held or a loader naming another hash rule", async () => {
    const env = await fresh();
    const w = world({ a: "1" });
    const { held: _h, ...noHeld } = env.loader;
    await expect(plan(env, w, { loader: noHeld })).rejects.toThrow("held and applyArchival");
    await expect(
      plan(env, w, { loader: { ...env.loader, hashRule: opaque("other") } }),
    ).rejects.toThrow("planConnector(): loader.hashRule");
  });
});
