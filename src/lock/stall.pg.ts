// rootstock-test: driver-only
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import type { Sql } from "../db/index.ts";
import {
  openSecond,
  openTestTransactor,
  type TestTransactor,
} from "../db/transactor.pg-support.ts";
import { applyRootstockMigrations } from "../migrate/apply.ts";
import { schemaFactory } from "../migrate/fixtures.pg-support.ts";
import { migrateSlice } from "../migrate/slice.ts";
import {
  killBackend,
  lockDriver,
  lockHeldWithin,
  openBunSqlClient,
  openPostgresJsClient,
  openRaw,
  testUrl,
} from "./fixtures.pg-support.ts";
import {
  acquireRunLock,
  type LockDeps,
  type LockEvent,
  type LockSession,
  type LockSlice,
  lockSlice,
  locksHeld,
  RootstockLockError,
} from "./index.ts";
import { bunSqlLockSession, postgresJsLockSession } from "./session.ts";
import { B0, B1, B2 } from "./statements.ts";
import { createTurnQueue } from "./turns.ts";

// #41: a gate probe that stalls recovers on a fresh session. The lock session
// goes through a TCP proxy that can black-hole a connection the way a silently
// dropped socket does: bytes stop in both directions and nothing errors.

let main: TestTransactor;
let admin: TestTransactor;
let adminSql: Sql;
const { schema, dropAll } = schemaFactory("rs_st");
const driver = lockDriver();
let slice: LockSlice;
/** The same slice with block mode (w4d §8.1), for LB3c. */
let blockSlice: LockSlice;

interface Link {
  frozen: boolean;
  /** Whether the proxy ends the server side when the client side closes. */
  forwardClose: boolean;
  upstream?: Socket<undefined>;
  pending: Uint8Array[];
}

/** A byte-forwarding proxy to the test server; `freeze` black-holes every connection open now. */
interface Proxy {
  url: string;
  freeze(opts: { forwardClose: boolean }): void;
  stop(): void;
}

function startProxy(): Proxy {
  const target = new URL(testUrl());
  const links = new Set<Link>();
  const byClient = new WeakMap<Socket<undefined>, Link>();
  const server = Bun.listen<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(client) {
        const link: Link = { frozen: false, forwardClose: true, pending: [] };
        links.add(link);
        byClient.set(client, link);
        link.upstream = await Bun.connect<undefined>({
          hostname: target.hostname,
          port: Number(target.port || 5432),
          socket: {
            data(_, buf) {
              if (!link.frozen) client.write(buf);
            },
            close() {
              if (!link.frozen) client.end();
            },
            error() {},
          },
        });
        for (const buf of link.pending.splice(0)) link.upstream.write(buf);
      },
      data(client, buf) {
        const link = byClient.get(client);
        if (link === undefined || link.frozen) return;
        if (link.upstream === undefined) link.pending.push(new Uint8Array(buf));
        else link.upstream.write(buf);
      },
      close(client) {
        const link = byClient.get(client);
        if (link?.forwardClose) link.upstream?.end();
      },
      error() {},
    },
  });
  const url = new URL(testUrl());
  url.hostname = "127.0.0.1";
  url.port = String(server.port);
  return {
    url: url.toString(),
    freeze({ forwardClose }) {
      for (const link of links) {
        link.frozen = true;
        link.forwardClose = forwardClose;
      }
    },
    stop() {
      for (const link of links) link.upstream?.end();
      server.stop(true);
    },
  };
}

function open(url: string): () => LockSession {
  return () =>
    driver === "bun-sql"
      ? bunSqlLockSession(openBunSqlClient(1, url), slice)
      : postgresJsLockSession(openPostgresJsClient(1, url), slice);
}

function deps(events: LockEvent[]): LockDeps {
  return {
    now: () => Date.now(),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    randomUUID: () => crypto.randomUUID(),
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const t = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        });
      }),
    onEvent: (e) => events.push(e),
  };
}

const acquiredPid = (events: LockEvent[]) => {
  const e = events.find((x) => x.type === "lock.acquired");
  if (e?.type !== "lock.acquired") throw new Error("no lock.acquired event");
  return e.pid;
};

async function backendAlive(pid: number): Promise<boolean> {
  const rows = await adminSql.unsafe("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid]);
  return rows.length > 0;
}

beforeAll(async () => {
  main = openTestTransactor();
  admin = openSecond();
  adminSql = admin.transactor.sql;
  const s = schema();
  await applyRootstockMigrations(main.transactor, migrateSlice({ schema: s }));
  slice = lockSlice({
    table: { schema: s },
    profile: "lock",
    names: ["stall-a", "stall-b", "stall-c"],
    heartbeatSeconds: 5,
    probeStallSeconds: 6,
    maxRecoveries: 3,
    endTimeoutSeconds: 1,
    wait: { maxMs: 0, pollIntervalMs: 50 },
  });
  blockSlice = lockSlice({
    table: { schema: s },
    profile: "lock",
    names: ["stall-d"],
    heartbeatSeconds: 5,
    probeStallSeconds: 6,
    maxRecoveries: 3,
    endTimeoutSeconds: 1,
    wait: { maxMs: 5000, pollIntervalMs: 50, block: { checkIntervalMs: 200 } },
  });
});

afterAll(async () => {
  await dropAll(main.transactor.sql);
  await admin.close();
  await main.close();
});

describe("#41: a stalled probe recovers on a fresh session", () => {
  test("S1: a stalled backend that hears the close frees the lock, and the fresh session takes it", async () => {
    const proxy = startProxy();
    const events: LockEvent[] = [];
    const lock = await acquireRunLock(open(proxy.url), slice, "stall-a", deps(events));
    try {
      const old = acquiredPid(events);
      proxy.freeze({ forwardClose: true });
      await lock.ensureExclusive();
      const recovered = events.find((e) => e.type === "lock.recovered");
      expect(recovered?.type === "lock.recovered" && recovered.pid).not.toBe(old);
      // A backend frees its locks before it leaves pg_stat_activity.
      const deadline = Date.now() + 5_000;
      while ((await backendAlive(old)) && Date.now() < deadline) await Bun.sleep(10);
      expect(await backendAlive(old)).toBe(false);
      await lock.ensureExclusive();
      expect((await locksHeld(adminSql, ["stall-a"])).get("stall-a")).toBe(true);
    } finally {
      await lock.release();
      proxy.stop();
    }
    expect((await locksHeld(adminSql, ["stall-a"])).get("stall-a")).toBe(false);
  }, 30_000);

  test("S2: a black-holed backend the server keeps is ended by the recovery, which then takes the lock", async () => {
    const proxy = startProxy();
    const events: LockEvent[] = [];
    const lock = await acquireRunLock(open(proxy.url), slice, "stall-b", deps(events));
    try {
      const old = acquiredPid(events);
      proxy.freeze({ forwardClose: false });
      await lock.ensureExclusive();
      expect(events).toContainEqual({
        type: "lock.stalled_backend_terminated",
        name: "stall-b",
        attempt: 1,
        pid: old,
      });
      expect(events.map((e) => e.type).at(-1)).toBe("lock.recovered");
      expect(await backendAlive(old)).toBe(false);
      await lock.ensureExclusive();
      expect((await locksHeld(adminSql, ["stall-b"])).get("stall-b")).toBe(true);
    } finally {
      await lock.release();
      proxy.stop();
    }
    expect((await locksHeld(adminSql, ["stall-b"])).get("stall-b")).toBe(false);
  }, 30_000);

  test("S3: a lock another backend took in the gap is left alone: the recovery refuses held", async () => {
    const proxy = startProxy();
    const events: LockEvent[] = [];
    const lock = await acquireRunLock(open(proxy.url), slice, "stall-c", deps(events));
    const old = acquiredPid(events);
    const other = openRaw();
    try {
      proxy.freeze({ forwardClose: false });
      const gate = lock.ensureExclusive().then(
        () => undefined,
        (e: unknown) => e,
      );
      // The server reaps the stalled backend and another run's try-lock takes
      // the lock before it fences, all inside the probe's stall window.
      await killBackend(adminSql, old);
      const [taken] = await other.sql.unsafe(
        "SELECT pg_try_advisory_lock(hashtext($1)) AS locked, pg_backend_pid() AS pid",
        ["stall-c"],
      );
      expect(taken?.locked).toBe(true);
      const err = await gate;
      expect(err).toBeInstanceOf(RootstockLockError);
      expect((err as RootstockLockError).code).toBe("ERR_ROOTSTOCK_LOCK_UNVERIFIABLE");
      expect(events.at(-1)).toEqual({
        type: "lock.recovery_refused",
        name: "stall-c",
        attempt: 1,
        reason: "held",
      });
      expect(events.map((e) => e.type)).not.toContain("lock.stalled_backend_terminated");
      expect(await backendAlive(Number(taken?.pid))).toBe(true);
    } finally {
      await lock.release();
      await other.end();
      proxy.stop();
    }
    // The other backend frees the lock as it exits, after its close returns.
    expect(await lockHeldWithin(adminSql, "stall-c", false)).toBe(false);
  }, 30_000);
});

describe("w4d §8.1 with 0.7.0's recovery", () => {
  test("LB3c: a block-mode lock whose gate probe stalls recovers on a fresh session that ran no B statement", async () => {
    const proxy = startProxy();
    const events: LockEvent[] = [];
    /** Every session the lock opened, with the texts it was sent. */
    const opened: { session: LockSession; sent: string[] }[] = [];
    const recordingOpen = () => {
      const base =
        driver === "bun-sql"
          ? bunSqlLockSession(openBunSqlClient(1, proxy.url), blockSlice)
          : postgresJsLockSession(openPostgresJsClient(1, proxy.url), blockSlice);
      const sent: string[] = [];
      const unsafe = (q: string, p?: readonly unknown[]) => {
        sent.push(q);
        return base.sql.unsafe(q, p);
      };
      const session: LockSession = {
        ...base,
        sql: Object.assign(
          (strings: TemplateStringsArray, ...values: unknown[]) => base.sql(strings, ...values),
          { unsafe },
        ) as unknown as Sql,
      };
      opened.push({ session: base, sent });
      return session;
    };
    const lock = await acquireRunLock(recordingOpen, blockSlice, "stall-d", deps(events), {
      wait: { mode: "block", ms: 1000, turns: createTurnQueue() },
    });
    const fresh = openRaw();
    try {
      const old = acquiredPid(events);
      expect(events.find((e) => e.type === "lock.wait")).toMatchObject({
        mode: "block",
        outcome: "acquired",
      });
      expect(opened[0]?.sent.slice(0, 4)).toEqual([B0, B1, B2, B1]);
      proxy.freeze({ forwardClose: true });
      await lock.ensureExclusive();
      const recovered = events.find((e) => e.type === "lock.recovered");
      expect(recovered).toBeDefined();
      expect(recovered?.type === "lock.recovered" && recovered.pid).not.toBe(old);
      expect(opened).toHaveLength(2);
      const replacement = opened[1] as { session: LockSession; sent: string[] };
      for (const b of [B0, B1, B2]) expect(replacement.sent).not.toContain(b);
      const [defaults] = await fresh.sql.unsafe("SELECT current_setting('lock_timeout') AS lt");
      const [now] = await replacement.session.sql.unsafe(
        "SELECT current_setting('lock_timeout') AS lt",
      );
      expect(now?.lt).toBe(defaults?.lt);
      await lock.ensureExclusive();
      expect((await locksHeld(adminSql, ["stall-d"])).get("stall-d")).toBe(true);
    } finally {
      await lock.release();
      await fresh.end();
      proxy.stop();
    }
    expect((await locksHeld(adminSql, ["stall-d"])).get("stall-d")).toBe(false);
  }, 30_000);
});
