// Liveness and readiness (contract §4). The consumer mounts both on its own
// routes; neither is a profile route.

import {
  type BunSqlClientLike,
  bunSqlOptions,
  bunSqlTransactor,
  type ClientSlice,
  type PostgresJsClientLike,
  postgresJsOptions,
  postgresJsTransactor,
  type Sql,
  type Transactor,
} from "../db/index.ts";
import { isMigrationReady, type MigrationStatus } from "../migrate/index.ts";
import { raceDeadline } from "./deadline.ts";
import { className, configError, isNonNegativeNumber } from "./errors.ts";
import type { Clock, LogEvent, Timers } from "./types.ts";

/** A JSON body serialized once; every call answers 200 with it. */
export function liveness(o: {
  fields: Readonly<Record<string, string | number | boolean | null>>;
  headers: Readonly<Record<string, string>>;
}): () => Response {
  const body = JSON.stringify(o.fields);
  const headers = { ...o.headers };
  return () => new Response(body, { status: 200, headers });
}

export interface ProbeTiming {
  /** Bounds the answer, not the computation. */
  timeoutMs: number;
  /** How long a verdict (an `undefined` one included) is reused. */
  cacheTtlMs: number;
  /** No new computation while one younger than this is still running. */
  pendingMaxMs: number;
  /**
   * Throttles a probe's failure logs. 0 (the default) logs every failed,
   * timed-out or skipped computation. Above 0, the first failure of a streak
   * logs, failures within this many ms of the last logged one are only
   * counted, and the next failure log carries `suppressed: n` (the count since
   * the last logged line, within one streak). A success ends the streak and
   * drops its count, so the next failure logs at once with no `suppressed`.
   */
  logRepeatMs?: number;
}

function assertTiming(fn: string, t: ProbeTiming): void {
  for (const k of ["timeoutMs", "cacheTtlMs", "pendingMaxMs"] as const) {
    const v = t?.[k];
    if (!isNonNegativeNumber(v)) {
      throw configError(fn, `timing.${k} must be a finite number >= 0`, v);
    }
  }
  const repeat = t.logRepeatMs;
  if (repeat !== undefined && !isNonNegativeNumber(repeat)) {
    throw configError(fn, "timing.logRepeatMs must be a finite number >= 0", repeat);
  }
}

/**
 * The failure-log gate of one probe (`ProbeTiming.logRepeatMs`): `fail` logs
 * or counts, `ok` ends the streak.
 */
function failureLog(
  repeatMs: number,
  clock: Clock,
  log: LogEvent,
): { fail: (event: string, fields: Record<string, unknown>) => void; ok: () => void } {
  let lastLoggedAt: number | undefined;
  let suppressed = 0;
  return {
    fail(event, fields) {
      const now = clock.monotonic();
      if (repeatMs > 0 && lastLoggedAt !== undefined && now - lastLoggedAt < repeatMs) {
        suppressed++;
        return;
      }
      if (repeatMs > 0) lastLoggedAt = now;
      const n = suppressed;
      suppressed = 0;
      log(event, n > 0 ? { ...fields, suppressed: n } : fields);
    },
    ok() {
      lastLoggedAt = undefined;
      suppressed = 0;
    },
  };
}

/**
 * One computation in flight at a time, its verdict cached for `cacheTtlMs`,
 * the answer bounded by `timeoutMs`, and no new computation while one is
 * still running and younger than `pendingMaxMs` (a wedged database is not
 * hit again on every poll). Never rejects: a failed, timed-out or skipped
 * computation answers `undefined` and logs `serve.probe_failed`,
 * `serve.probe_timeout` or `serve.probe_skipped` with `probe: label`
 * (throttled by `timing.logRepeatMs`). Durations read `clock.monotonic()`.
 */
export function cachedProbe<T>(
  compute: () => Promise<T>,
  timing: ProbeTiming,
  label: string,
  deps: { clock: Clock; timers: Timers; log: LogEvent },
): () => Promise<T | undefined> {
  assertTiming("cachedProbe", timing);
  const { clock, timers, log } = deps;
  const failures = failureLog(timing.logRepeatMs ?? 0, clock, log);
  let inFlight: Promise<T | undefined> | undefined;
  let verdict: { state: T | undefined; expiresAt: number } | undefined;
  let pendingSince: number | undefined;

  const probeOnce = async (): Promise<T | undefined> => {
    const pendingMs = pendingSince === undefined ? undefined : clock.monotonic() - pendingSince;
    if (pendingMs !== undefined && pendingMs < timing.pendingMaxMs) {
      failures.fail("serve.probe_skipped", { probe: label, pendingMs: Math.round(pendingMs) });
      return undefined;
    }
    const startedAt = clock.monotonic();
    pendingSince = startedAt;
    const settle = () => {
      if (pendingSince === startedAt) pendingSince = undefined;
    };
    // Through .then, so a compute that throws synchronously rejects instead.
    const query = Promise.resolve().then(compute);
    void query.then(settle, settle);
    try {
      const outcome = await raceDeadline(timers, timing.timeoutMs, query);
      if (outcome === "timeout") {
        failures.fail("serve.probe_timeout", { probe: label, timeoutMs: timing.timeoutMs });
        return undefined;
      }
      failures.ok();
      return outcome.value;
    } catch (err) {
      // The message is for the operator's log only; the unauthenticated route never carries it.
      failures.fail("serve.probe_failed", { probe: label, errorClass: className(err), error: err });
      return undefined;
    }
  };

  return () => {
    if (verdict && clock.monotonic() < verdict.expiresAt) return Promise.resolve(verdict.state);
    // probeOnce catches its own failures, but a throwing `log` would still
    // reject it; the probe answers undefined then, and inFlight is cleared.
    inFlight ??= probeOnce()
      .catch((): T | undefined => undefined)
      .then((state) => {
        verdict = { state, expiresAt: clock.monotonic() + timing.cacheTtlMs };
        inFlight = undefined;
        return state;
      });
    return inFlight;
  };
}

/** `select 1`; rejects with the driver's error. */
export function dbProbe(sql: Sql): () => Promise<"ok"> {
  return async () => {
    await sql`select 1`;
    return "ok";
  };
}

export interface MigrationsVerdict {
  readonly ok: boolean;
  readonly behind: readonly string[];
  readonly ahead: readonly string[];
  readonly tampered: readonly string[];
}

/**
 * Readiness's view of a migration status: `ok` is false only when the
 * database is behind the image or a recorded file changed. Ahead is reported
 * and stays ready (an old instance after a deploy's migrate is ahead by
 * design). Ids only, `<source>/<id>`, never hashes.
 */
export function migrationsProbe(
  read: () => Promise<MigrationStatus>,
): () => Promise<MigrationsVerdict> {
  return async () => {
    const status = await read();
    return Object.freeze({
      ok: isMigrationReady(status),
      behind: status.sources.flatMap((s) => s.pending.map((m) => `${s.source}/${m.id}`)),
      ahead: status.sources.flatMap((s) => s.ahead.map((id) => `${s.source}/${id}`)),
      tampered: status.sources.flatMap((s) => s.tampered.map((t) => `${s.source}/${t.id}`)),
    });
  };
}

/**
 * `{ status, sha, db, ...probes }`: probes in insertion order. 503 when `db`
 * is not "ok" (`null` db answers "unconfigured", which is not ready) or a
 * gating probe reports `ok: false` or answers nothing. The db probe and every
 * other probe go through `cachedProbe` with `timing`. Readiness fails closed
 * (D116): `db` and a gating probe read "unreachable" when their probe answers
 * nothing (a timeout, a throw, a skip). The first "ok" db after that logs
 * `serve.ready_recovered` `{}`; for a gating probe, the first answer without
 * `ok: false` after that logs it with `{ probe }` (an `ok: false` answer keeps
 * it pending). A throwing `log` is ignored there. A non-gating probe that
 * answers nothing is omitted and never logs `serve.ready_recovered`.
 */
export function readiness(o: {
  sha: string | null;
  db: (() => Promise<"ok">) | null;
  probes: Readonly<
    Record<string, { read: () => Promise<{ ok?: boolean } | undefined>; gates: boolean }>
  >;
  headers: Readonly<Record<string, string>>;
  timing: ProbeTiming;
  clock: Clock;
  timers: Timers;
  log: LogEvent;
}): () => Promise<Response> {
  assertTiming("readiness", o.timing);
  const deps = { clock: o.clock, timers: o.timers, log: o.log };
  const db = o.db === null ? null : cachedProbe(o.db, o.timing, "db", deps);
  const probes = Object.entries(o.probes).map(
    ([name, p]) => [name, p.gates, cachedProbe(p.read, o.timing, name, deps)] as const,
  );
  const headers = { ...o.headers };
  let lastDb: "ok" | "unreachable" | undefined;
  const unreachable = new Set<string>();
  // State is updated before this runs, so a throwing log cannot repeat it.
  const recovered = (fields: Record<string, unknown>) => {
    try {
      o.log("serve.ready_recovered", fields);
    } catch {
      // The log is best-effort; readiness answers regardless.
    }
  };
  return async () => {
    const [dbState, ...values] = await Promise.all([
      db === null ? Promise.resolve("unconfigured" as const) : db(),
      ...probes.map(([, , read]) => read()),
    ]);
    const dbField = dbState === undefined ? "unreachable" : dbState;
    if (dbField !== "unconfigured") {
      const wasUnreachable = lastDb === "unreachable";
      lastDb = dbField;
      if (dbField === "ok" && wasUnreachable) recovered({});
    }
    const fields: Record<string, unknown> = {};
    let ok = dbField === "ok";
    probes.forEach(([name, gates], i) => {
      const v = values[i];
      if (v === undefined) {
        if (!gates) return;
        fields[name] = "unreachable";
        unreachable.add(name);
        ok = false;
        return;
      }
      if (v.ok !== false && unreachable.delete(name)) recovered({ probe: name });
      fields[name] = v;
      if (gates && v.ok === false) ok = false;
    });
    const body = { status: ok ? "ok" : "not_ready", sha: o.sha, db: dbField, ...fields };
    return new Response(JSON.stringify(body), { status: ok ? 200 : 503, headers });
  };
}

type DriverOptions = Readonly<Record<string, unknown>>;

/**
 * How `probePool` opens its client: the driver, and a function that builds
 * the client from the rendered profile options (`postgresJsOptions` or
 * `bunSqlOptions`). The consumer owns the URL and anything else it spreads
 * over the options (postgres.js's `onnotice`, `ssl`).
 */
export type ProbePoolDriver =
  | {
      readonly driver: "postgres-js";
      readonly open: (
        options: DriverOptions,
      ) => PostgresJsClientLike & { end(o: { timeout: number }): PromiseLike<unknown> };
    }
  | {
      readonly driver: "bun-sql";
      readonly open: (
        options: DriverOptions,
      ) => BunSqlClientLike & { close(o: { timeout: number }): PromiseLike<unknown> };
    };

/**
 * A dedicated small client for a probe that reads another database (an auth
 * database whose own pool is not a rootstock driver, say), built at once
 * from the client slice's `profile` ("probe" by default), wrapped in its
 * driver's transactor and handed to `reader`. Both drivers connect lazily:
 * building the client opens no connection, so the first read pays the
 * connect (inside its probe's budget) unless the consumer warms it with a
 * read at boot. After that the connection stays open between reads, so a
 * poll does not spend its budget connecting. `close` ends it with a 1 s
 * timeout (`end` on postgres.js, `close` on Bun.SQL); call it only once the
 * server has stopped accepting `/ready` polls (after `server.stop`), or a
 * poll in between reads a closed client and fails. A `reader` that throws
 * closes the client the same way (its error ignored) and rethrows.
 */
export function probePool<T>(o: {
  client: ClientSlice;
  profile?: string;
  connect: ProbePoolDriver;
  reader: (transactor: Transactor) => () => Promise<T>;
}): { read: () => Promise<T>; close: () => Promise<void> } {
  const profile = o.profile ?? "probe";
  const wrap = (transactor: Transactor, end: () => PromiseLike<unknown>) => {
    let read: () => Promise<T>;
    try {
      read = o.reader(transactor);
    } catch (err) {
      // The client is already open; do not leak it.
      Promise.resolve()
        .then(end)
        .catch(() => {});
      throw err;
    }
    return {
      read,
      close: async () => {
        await end();
      },
    };
  };
  if (o.connect.driver === "postgres-js") {
    const sql = o.connect.open(postgresJsOptions(o.client, profile));
    return wrap(postgresJsTransactor(sql), () => sql.end({ timeout: 1 }));
  }
  const sql = o.connect.open(bunSqlOptions(o.client, profile));
  return wrap(bunSqlTransactor(sql), () => sql.close({ timeout: 1 }));
}
