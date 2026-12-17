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
import {
  type Connector,
  type ConnectorRef,
  type FailureKind,
  type ListingPolicy,
  type Loader,
  opaque,
  outageBreaker,
} from "./connector.ts";
import { type ConnectorRunArgs, planConnector, runConnector } from "./host.ts";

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

/** A sorted in-memory source: cursor = the last id; a listing from one is incremental. */
function world(init: Record<string, string>) {
  const items = new Map(Object.entries(init));
  const fetched: string[] = [];
  const failing = new Map<string, FailureKind>();
  const gone: string[] = [];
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
  return { items, fetched, failing, gone, connector };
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

async function run(
  env: Env,
  connector: Connector<ConnectorRef, Doc>,
  over: Partial<ConnectorRunArgs<ConnectorRef, Doc, unknown>> = {},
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
      env.deps,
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
    w.items.delete("b");
    // A sweep lists from no cursor: complete, so b's absence archives it.
    const sweep = await run(env, w.connector, { listMode: "sweep" });
    expect(sweep).toMatchObject({ status: "ok", unchanged: 2, applied: { archived: 1 } });
    expect(await live(env)).toEqual(["a", "c"]);
    expect(await cursorOf(sql, env)).toBe("c");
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
    const again = await run(env, w.connector, { redrive: true });
    expect(again).toMatchObject({ status: "ok", written: 1, redriven: 1 });
    expect(w.fetched).toEqual(["a"]);
    expect(await cursorOf(sql, env)).toBe("b");
    expect(await live(env)).toEqual(["a", "b"]);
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
    // A later run sharing the breaker asks for nothing; the app's hook decides the row.
    const later = await run(env, w.connector, {
      outage,
      onOutage: (_s, ctx) => ctx.reason("outage earlier in the run"),
    });
    expect(later.status).toBe("ok");
    expect(w.fetched).toEqual(["a", "b"]);
  });

  test("refuses a loader that does not fit before any I/O", async () => {
    const env = await fresh();
    const { connector } = world({});
    await expect(run(env, connector, { loader: { ...env.loader, maxBatch: 1 } })).rejects.toThrow(
      "maxBatch",
    );
    await expect(
      run(env, connector, { loader: { ...env.loader, surface: "other" } }),
    ).rejects.toThrow("surface");
    const { held: _h, ...noHeld } = env.loader;
    await expect(run(env, connector, { loader: noHeld })).rejects.toThrow("held and applyArchival");
    await expect(
      run(env, { ...connector, refOf: undefined } as Connector<ConnectorRef, Doc>, {
        redrive: true,
      }),
    ).rejects.toThrow("refOf");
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
});
