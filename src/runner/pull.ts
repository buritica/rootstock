import { forEachBounded } from "../concurrency/index.ts";
import type { TxSql } from "../db/index.ts";
import { declaredEntry, intIn, q, safeHook } from "../internal/slice.ts";
import type { RunLock } from "../lock/index.ts";
import { getCursor, setCursor } from "../queue/index.ts";
import {
  type Breaker,
  consecutiveBreaker,
  pendingQuarantine,
  quarantineSafe,
  type Run,
  type RunsDeps,
  type RunsSlice,
  resolveQuarantine,
  startRun,
} from "../runs/index.ts";
import { withLoadContext } from "./context.ts";
import { checkTransactor, input, isFn, RootstockRunnerError } from "./errors.ts";
import type {
  BeforeSettleContext,
  Exclusion,
  LoadContext,
  PlanAction,
  PlanArgs,
  PlanDeps,
  PlanItem,
  PullArgs,
  PullCounts,
  PullDeps,
  PullDoc,
  PullFailure,
  PullListing,
  PullPlan,
  PullRef,
  PullReport,
  PullSource,
  RunnerEvent,
} from "./types.ts";

/** The inclusive bounds `runPull` and `planPull` accept for `batchSize` and `fetchConcurrency`. */
export const PULL_BOUNDS = Object.freeze({
  batchSize: Object.freeze({ lo: 1, hi: 10_000 }),
  fetchConcurrency: Object.freeze({ lo: 1, hi: 64 }),
} as const);
const REFS = { lo: 1, hi: 1_000_000 } as const;

/** An error's message when it has a non-empty one, else its string form. Never throws. */
export function messageOf(err: unknown): string {
  try {
    const m = (err as { message?: unknown } | null)?.message;
    if (typeof m === "string" && m !== "") return m;
  } catch {
    // Falls through to the string form.
  }
  try {
    return String(err);
  } catch {
    return "unprintable error";
  }
}

/** The id-mismatch text (T1). */
export const defaultMismatchReason = (asked: string, got: unknown): string =>
  `fetched a doc for a different externalId: asked for ${asked}, got ${safeString(got)}`;

function safeString(v: unknown): string {
  try {
    return String(v);
  } catch {
    return "unprintable value";
  }
}

/** A consumer's text function, falling back to `fallback` on a throw or a non-string. */
function guardedText<A extends unknown[]>(
  fn: ((...a: A) => string) | undefined,
  fallback: (...a: A) => string,
): (...a: A) => string {
  if (fn === undefined) return fallback;
  return (...a) => {
    try {
      const out = fn(...a);
      if (typeof out === "string") return out;
    } catch {
      // Falls back below.
    }
    return fallback(...a);
  };
}

/** The runner's own reason for each failure (contract §2.5). */
export function defaultReason(
  f: PullFailure,
  describe: (err: unknown) => string = messageOf,
): string {
  const d = guardedText(describe, messageOf);
  switch (f.kind) {
    case "options": {
      const b = PULL_BOUNDS[f.field];
      return `rootstock runner: ${f.field} must be an integer in ${b.lo}–${b.hi}, got ${q(f.value)}`;
    }
    case "list":
      return `rootstock runner: list failed: ${d(f.error)}`;
    case "lost-lock":
      return `rootstock runner: lost the run lock: ${d(f.error)}`;
    case "batch":
      return `rootstock runner: batch failed: ${d(f.error)}`;
    case "quota":
      return `rootstock runner: ${f.count} quota failures in a row; the run stopped after ${f.externalId}, committed through it`;
    case "cursor":
      return `rootstock runner: could not store the cursor on an empty listing: ${d(f.error)}`;
    case "threw":
      return `rootstock runner: run threw: ${d(f.error)}`;
    case "before-settle":
      return `rootstock runner: beforeSettle failed: ${d(f.error)}`;
    case "identity":
      return "rootstock runner: the buckets do not balance";
  }
}

/** "Set" means a non-empty string (F17). */
const hasHash = (h: unknown): h is string => typeof h === "string" && h !== "";

/** P7.3: the listing's hash matches the stored one, so the ref is skipped before any fetch. */
const skipBeforeFetch = (ref: PullRef, known: ReadonlyMap<string, string | null>): boolean =>
  hasHash(ref.contentHash) && known.get(ref.externalId) === ref.contentHash;

/** P7.5 g: only the fetch knew the hash, and it matches the stored one. */
const unchangedAfterFetch = (
  ref: PullRef,
  doc: PullDoc,
  known: ReadonlyMap<string, string | null>,
): boolean =>
  !hasHash(ref.contentHash) &&
  hasHash(doc.contentHash) &&
  known.get(doc.externalId) === doc.contentHash;

/**
 * Shape checks shared by runPull and planPull; every refusal is before any
 * I/O. `load` is required by a run, optional in a plan.
 */
function checkSource(fn: string, source: unknown, since: unknown, needsLoad: boolean): void {
  const s = source as Partial<PullSource<PullRef, PullDoc, unknown>> | null;
  if (typeof s !== "object" || s === null) throw input(fn, "source", "must be an object", source);
  if (typeof s.job !== "string" || s.job === "") {
    throw input(fn, "source.job", "must be a non-empty string", s.job);
  }
  for (const k of ["cursorOf", "list", "fetch", "existing"] as const) {
    if (!isFn(s[k])) throw input(fn, `source.${k}`, "must be a function", s[k]);
  }
  for (const k of ["load", "tryRepoint", "planLoad"] as const) {
    const required = k === "load" && needsLoad;
    if (required ? !isFn(s[k]) : s[k] !== undefined && !isFn(s[k])) {
      const what = required ? "must be a function" : "must be a function when given";
      throw input(fn, `source.${k}`, what, s[k]);
    }
  }
  if (since !== undefined) {
    if (!(since instanceof Date) || !Number.isFinite(since.getTime())) {
      throw input(fn, "since", "must be a valid Date when given", since);
    }
    if (s.boundedBackfill !== true) {
      throw new RootstockRunnerError(
        "ERR_ROOTSTOCK_RUNNER_BACKFILL",
        `${q(s.job)} cannot honour a backfill window (boundedBackfill is not declared) — refusing rather than listing the whole source`,
      );
    }
  }
}

type Quota = NonNullable<PullArgs<PullRef, PullDoc, unknown>["quota"]>;

/** `quota` is `{ make, isQuota }` or `{ breaker, isQuota }` naming a breaker the runs slice declares. */
function checkQuota(fn: string, quota: unknown, runs: unknown): void {
  if (quota === undefined) return;
  const shape = "must be { make, isQuota } or { breaker, isQuota } when given";
  if (typeof quota !== "object" || quota === null) throw input(fn, "quota", shape, quota);
  const qt: { make?: unknown; breaker?: unknown; isQuota?: unknown } = quota;
  if (!isFn(qt.isQuota)) throw input(fn, "quota", shape, quota);
  if (qt.breaker === undefined) {
    if (!isFn(qt.make)) throw input(fn, "quota", shape, quota);
    return;
  }
  if (qt.make !== undefined) throw input(fn, "quota", shape, quota);
  // The runs slice is validated later, at startRun; only its breaker map is read here.
  const breakers = (runs as Partial<RunsSlice> | null)?.breakers;
  if (
    typeof breakers !== "object" ||
    breakers === null ||
    declaredEntry(breakers, qt.breaker) === undefined
  ) {
    throw input(fn, "quota.breaker", "must name a breaker the runs slice declares", qt.breaker);
  }
}

/** P2: the run's one breaker, made fresh for this run. */
function makeBreaker(
  quota: Quota | undefined,
  runs: RunsSlice,
  deps: Pick<RunsDeps, "onEvent">,
): Breaker | undefined {
  if (quota === undefined) return undefined;
  // checkQuota: `breaker` set means no `make`, and `breaker` unset means `make`.
  if (quota.breaker !== undefined) return consecutiveBreaker(quota.breaker, runs, deps);
  return quota.make(deps);
}

function checkCommon(
  fn: string,
  a: { tx?: unknown; describe?: unknown; mismatchReason?: unknown },
): void {
  checkTransactor(fn, a.tx);
  for (const k of ["describe", "mismatchReason"] as const) {
    if (a[k] !== undefined && !isFn(a[k])) {
      throw input(fn, k, "must be a function when given", a[k]);
    }
  }
}

function checkLock(fn: string, lock: unknown, field: string): void {
  const l = lock as Partial<RunLock> | null;
  if (typeof l !== "object" || l === null || !isFn(l.ensureExclusive)) {
    throw input(fn, field, "must be a RunLock", lock);
  }
}

/** Exclusions summed and folded, first-seen order (P5); a refusal when malformed. */
function foldExclusions(
  excluded: readonly Exclusion[] | undefined,
): { total: number; reasons: Exclusion[] } | RootstockRunnerError {
  if (excluded === undefined) return { total: 0, reasons: [] };
  if (!Array.isArray(excluded)) {
    return input("list", "excluded", "must be an array when given", excluded);
  }
  const byReason = new Map<string, number>();
  let total = 0;
  for (const e of excluded) {
    const reason = (e as Exclusion | null)?.reason;
    const count = (e as Exclusion | null)?.count;
    if (
      typeof reason !== "string" ||
      reason === "" ||
      reason.includes("\u0000") ||
      !intIn(count, 0, Number.MAX_SAFE_INTEGER)
    ) {
      return input(
        "list",
        "excluded",
        "entries must be { reason: non-empty string without NUL, count: non-negative integer }",
        e,
      );
    }
    total += count;
    byReason.set(reason, (byReason.get(reason) ?? 0) + count);
  }
  return { total, reasons: [...byReason].map(([reason, count]) => ({ reason, count })) };
}

function checkListing<R extends PullRef>(listing: unknown): PullListing<R> {
  const l = listing as Partial<PullListing<R>> | null;
  if (typeof l !== "object" || l === null || !Array.isArray(l.refs)) {
    throw input("list", "result", "must be { refs: array }", listing);
  }
  for (const r of l.refs) {
    const id = (r as PullRef | null)?.externalId;
    // A NUL id could never be quarantined, so it would stall every later run on its batch.
    if (typeof id !== "string" || id === "" || id.includes("\u0000")) {
      throw input("list", "refs[]", "must each carry a non-empty externalId without NUL", r);
    }
  }
  return l as PullListing<R>;
}

/** Internal sentinel: a plan's transaction always rolls back. */
class PlanRollback extends Error {
  override readonly name = "PlanRollback";
}

/** A pass's fetch outcome for one ref position. */
type Fetched<D> = { doc: D } | { error: unknown };

type Klass = "dup-done" | "skip" | "fetch";

/**
 * Fetches the `fetch`-classified refs outside any transaction, at most
 * `width` at a time, gating before each. A fetch throw is that ref's outcome;
 * a gate throw rejects (after in-flight fetches settle).
 */
async function fetchAll<R extends PullRef, D extends PullDoc>(
  source: Pick<PullSource<R, D, unknown>, "fetch">,
  batch: readonly R[],
  klass: readonly Klass[],
  width: number,
  gate: (() => Promise<void>) | undefined,
): Promise<Map<number, Fetched<D>>> {
  const out = new Map<number, Fetched<D>>();
  const positions: number[] = [];
  klass.forEach((k, i) => {
    if (k === "fetch") positions.push(i);
  });
  await forEachBounded(
    positions,
    gate === undefined ? { width } : { width, before: gate },
    async (i) => {
      try {
        out.set(i, { doc: await source.fetch(batch[i] as R) });
      } catch (error) {
        out.set(i, { error });
      }
    },
  );
  return out;
}

interface Totals {
  fetched: number;
  written: number;
  unchanged: number;
  quarantined: number;
  repointed: number;
  resolved: number;
}

const zero = (): Totals => ({
  fetched: 0,
  written: 0,
  unchanged: 0,
  quarantined: 0,
  repointed: 0,
  resolved: 0,
});

/** A plan's LoadContext: nothing reaches a run. */
const PLAN_CTX: LoadContext = Object.freeze({
  quotaHit() {},
  meter() {},
  count() {},
});

/**
 * Runs a pull source to completion (contract §2.2, §14): start the run row,
 * read the cursor, list, then per batch fetch outside any transaction and
 * load inside one, the cursor moving with the batch that covers it. Settles
 * the row on every path. The lock is the caller's: gated, never released.
 * Each batch resolves the pending quarantine rows of ids it wrote or found
 * unchanged (skipped, repointed, equal after the fetch), except ids it
 * quarantined, and unchanged ids an earlier batch of this run quarantined.
 */
export async function runPull<R extends PullRef, D extends PullDoc, N>(
  args: PullArgs<R, D, N>,
  deps: PullDeps,
): Promise<PullReport> {
  const fn = "runPull";
  if (typeof args !== "object" || args === null) throw input(fn, "args", "must be an object", args);
  checkCommon(fn, args);
  checkLock(fn, args.lock, "lock");
  checkSource(fn, args.source, args.since, true);
  if (typeof args.mode !== "string") throw input(fn, "mode", "must be a string", args.mode);
  if (args.reasonOf !== undefined && !isFn(args.reasonOf)) {
    throw input(fn, "reasonOf", "must be a function when given", args.reasonOf);
  }
  if (args.afterRun !== undefined && !isFn(args.afterRun)) {
    throw input(fn, "afterRun", "must be a function when given", args.afterRun);
  }
  if (args.beforeSettle !== undefined && !isFn(args.beforeSettle)) {
    throw input(fn, "beforeSettle", "must be a function when given", args.beforeSettle);
  }
  checkQuota(fn, args.quota, args.runs);
  if (typeof deps !== "object" || deps === null || typeof deps.runs !== "object") {
    throw input(fn, "deps.runs", "must be RunsDeps", deps);
  }
  const { tx, source, lock, mode, since } = args;
  const backfill = since !== undefined;
  const emit = (e: RunnerEvent): void => safeHook(deps.onEvent, e);
  const describe = guardedText(args.describe, messageOf);
  const fallbackReason = (f: PullFailure): string => defaultReason(f, describe);
  const reasonOf = guardedText(args.reasonOf, fallbackReason);

  // P1
  let run: Run;
  try {
    run = await startRun(
      tx.sql,
      args.runs,
      {
        job: source.job,
        mode,
        lock,
        ...(args.afterRun === undefined ? {} : { afterRun: args.afterRun }),
      },
      deps.runs,
    );
  } catch (cause) {
    throw new RootstockRunnerError(
      "ERR_ROOTSTOCK_RUNNER_START",
      `could not start the run record: ${describe(cause)}`,
      { cause },
    );
  }
  emit({ type: "runner.pull_started", job: source.job, runId: run.id, mode, backfill });

  const counts: PullCounts = {
    listed: 0,
    excluded: 0,
    excludedReasons: [],
    ...zero(),
  };
  /** A run call that must never fail the pull: a refusal is an event. */
  const guarded = (call: "account" | "count" | "meter", f: () => void): void => {
    try {
      f();
    } catch (error) {
      emit({ type: "runner.settle_refused", job: source.job, runId: run.id, call, error });
    }
  };

  /** `beforeSettle`'s `ctx.reason`: the row's reason when the run settles ok. */
  let okReason: string | undefined;
  const settle = async (failure?: PullFailure, phase?: string): Promise<PullReport> => {
    // P9 (F19): account first, then each count, each guarded.
    guarded("account", () =>
      run.account({
        listed: counts.listed,
        written: counts.written,
        unchanged: counts.unchanged,
        quarantined: counts.quarantined,
        excluded: counts.excluded,
        excludedReasons: Object.fromEntries(counts.excludedReasons.map((e) => [e.reason, e.count])),
      }),
    );
    guarded("count", () => run.count("fetched", counts.fetched));
    guarded("count", () => run.count("repointed", counts.repointed));
    const balanced = balancedCounts(counts);
    const f: PullFailure | undefined = failure ?? (balanced ? undefined : { kind: "identity" });
    const status = f === undefined ? "ok" : "failed";
    const reason = f === undefined ? okReason : f.kind === "identity" ? undefined : reasonOf(f);
    const finish = await run.finish(status, { reason, phase });
    emit({
      type: "runner.pull_finished",
      job: source.job,
      runId: run.id,
      status,
      failure: f?.kind ?? null,
      recorded: finish.written,
      // Only the hook's `ctx.reason`, and only once the row carries it: absent otherwise.
      ...(f === undefined && reason !== undefined && finish.written ? { reason } : {}),
    });
    return {
      job: source.job,
      mode,
      runId: run.id,
      status,
      ...snapshotCounts(counts),
      ...(f === undefined ? {} : { failure: f }),
      finish,
    };
  };

  let settled = false;
  const settleOnce = (failure?: PullFailure, phase?: string): Promise<PullReport> => {
    settled = true;
    return settle(failure, phase);
  };
  try {
    return await pullLocked(args, deps, run, counts, settleOnce, emit, guarded, describe, (r) => {
      okReason = r;
    });
  } catch (error) {
    // The guard (F20): settle `threw` with the totals committed so far, rethrow the original.
    if (!settled) {
      try {
        await settle({ kind: "threw", error });
      } catch {
        // The original error is the one the caller needs.
      }
    }
    throw error;
  }
}

async function pullLocked<R extends PullRef, D extends PullDoc, N>(
  args: PullArgs<R, D, N>,
  deps: PullDeps,
  run: Run,
  counts: PullCounts,
  settle: (failure?: PullFailure, phase?: string) => Promise<PullReport>,
  emit: (e: RunnerEvent) => void,
  guarded: (call: "account" | "count" | "meter", f: () => void) => void,
  describe: (err: unknown) => string,
  setReason: (text: string) => void,
): Promise<PullReport> {
  const { tx, source, lock, since } = args;
  const backfill = since !== undefined;
  const mismatch = guardedText(args.mismatchReason, defaultMismatchReason);
  // P2
  const breaker = makeBreaker(args.quota, args.runs, deps.runs);
  // P3
  for (const field of ["batchSize", "fetchConcurrency"] as const) {
    const { lo, hi } = PULL_BOUNDS[field];
    if (!intIn(args[field], lo, hi)) return settle({ kind: "options", field, value: args[field] });
  }
  const gate = (): Promise<void> => lock.ensureExclusive();
  /** Set when a gate inside a batch transaction refused (F7). */
  let lost: { error: unknown } | undefined;
  const gateIn = async (): Promise<void> => {
    try {
      await gate();
    } catch (error) {
      lost = { error };
      throw error;
    }
  };
  const meter: LoadContext["meter"] = (model, inTok, outTok, opts) =>
    guarded("meter", () => run.meter(model, inTok, outTok, opts));
  const count: LoadContext["count"] = (name, n) => guarded("count", () => run.count(name, n));
  /** A throwing isQuota reads as "not quota": the load was already quarantined. */
  const isQuota = (err: unknown): boolean => {
    try {
      return args.quota?.isQuota(err) === true;
    } catch {
      return false;
    }
  };

  // P4
  try {
    await gate();
  } catch (error) {
    return settle({ kind: "lost-lock", error });
  }
  let listing: PullListing<R>;
  try {
    const cursor = backfill
      ? undefined
      : await getCursor(tx.sql, args.cursors, source.job, deps.queueHooks);
    listing = checkListing<R>(await source.list(cursor, since));
  } catch (error) {
    return settle({ kind: "list", error });
  }
  // P5
  const folded = foldExclusions(listing.excluded);
  if (folded instanceof RootstockRunnerError) return settle({ kind: "list", error: folded });
  const refs = listing.refs;
  counts.excluded = folded.total;
  counts.excludedReasons = folded.reasons;
  counts.listed = refs.length + folded.total;

  // P6: ids already processed this run (a repeat of one is a duplicate).
  const processed = new Set<string>();
  // Ids quarantined by an earlier batch of this run: a later unchanged
  // sighting (a stale listing hash, say) must not resolve that fresh failure.
  const quarantinedThisRun = new Set<string>();
  // The job's pending quarantine ids, read once before the first batch. The
  // lock holder is the only writer of this job's rows, so the set stays true
  // for the run once each batch's own quarantines are added; step 3 then
  // asks the database only about ids that can resolve, and nothing at all
  // when none can. Null when the read failed: step 3 asks per batch instead.
  let pendingIds: Set<string> | null = null;
  if (refs.length > 0) {
    try {
      pendingIds = new Set(
        (await pendingQuarantine(tx.sql, args.quarantine, { job: source.job })).map(
          (p) => p.externalId,
        ),
      );
    } catch {
      pendingIds = null;
    }
  }

  // P7
  let batchNo = 0;
  for (let at = 0; at < refs.length; at += args.batchSize) {
    const batch = refs.slice(at, at + args.batchSize);
    batchNo += 1;
    // P7.1
    try {
      await gate();
    } catch (error) {
      return settle({ kind: "lost-lock", error });
    }
    const ids = batch.map((r) => r.externalId);
    // P7.2
    let known: ReadonlyMap<string, string | null>;
    try {
      known = await source.existing(ids);
    } catch (error) {
      return settle({ kind: "batch", error });
    }
    // P7.3
    const klass: Klass[] = batch.map((r) => {
      if (processed.has(r.externalId)) return "dup-done";
      return skipBeforeFetch(r, known) ? "skip" : "fetch";
    });
    // P7.4
    let fetched: Map<number, Fetched<D>>;
    try {
      fetched = await fetchAll(source, batch, klass, args.fetchConcurrency, gate);
      // P7.4, last gate: the fetches may have taken minutes.
      await gate();
    } catch (error) {
      return settle({ kind: "lost-lock", error });
    }

    // P7.5
    const b = zero();
    const batchProcessed = new Set<string>();
    const quarantinedHere = new Set<string>();
    /** The batch position of the ref that tripped the breaker (F6), else -1. */
    let trippedAt = -1;
    /** Ids this batch resolved, by cause; reported once the batch commits. */
    let resolvedHere: { written: string[]; unchanged: string[] } = { written: [], unchanged: [] };
    try {
      await tx.begin(async (t: TxSql<N>) => {
        // Ids whose pending quarantine rows step 3 may resolve: written here,
        // or found unchanged (stored hash equal to the listing's or the
        // fetched doc's, or claimed by tryRepoint).
        const written: string[] = [];
        const unchanged: string[] = [];
        const put = async (externalId: string, payload: unknown, reason: string): Promise<void> => {
          await quarantineSafe(
            t,
            args.quarantine,
            { job: source.job, externalId, payload, reason, runId: run.id },
            deps.runs,
          );
          b.quarantined += 1;
          quarantinedHere.add(externalId);
        };

        /** One ref (P7.5 a–h); what it tells the breaker. */
        const step = async (i: number, ref: R): Promise<"hit" | "clear" | "none"> => {
          const id = ref.externalId;
          // a
          if (klass[i] === "dup-done" || batchProcessed.has(id)) {
            b.quarantined += 1;
            return "none";
          }
          // b
          if (klass[i] === "skip") {
            b.unchanged += 1;
            batchProcessed.add(id);
            unchanged.push(id);
            return "none";
          }
          const got = fetched.get(i) as Fetched<D>;
          // c
          if ("error" in got) {
            await put(id, ref, describe(got.error));
            return "none";
          }
          const doc = got.doc;
          // d
          if (doc?.externalId !== id) {
            await put(id, ref, mismatch(id, doc?.externalId));
            return "none";
          }
          // e
          b.fetched += 1;
          // F7: gate before the doc's writes.
          await gateIn();
          // F1: a context per doc, so a late quotaHit never lands on the next doc.
          const quotaFlag = { hit: false };
          const ctx: LoadContext = {
            quotaHit: () => {
              quotaFlag.hit = true;
            },
            meter,
            count,
          };
          const hitOr = (other: "clear" | "none") => (quotaFlag.hit ? "hit" : other);
          // f
          const tryRepoint = source.tryRepoint;
          if (tryRepoint !== undefined && !known.has(doc.externalId)) {
            let claimed = false;
            try {
              claimed = await t.savepoint((sp, n) =>
                withLoadContext(ctx, () => tryRepoint.call(source, n, doc, ctx, sp)),
              );
            } catch (error) {
              emit({
                type: "runner.repoint_failed",
                job: source.job,
                runId: run.id,
                externalId: id,
                error,
              });
            }
            if (claimed === true) {
              b.repointed += 1;
              b.unchanged += 1;
              batchProcessed.add(id);
              unchanged.push(id);
              return hitOr("none");
            }
          }
          // g
          if (unchangedAfterFetch(ref, doc, known)) {
            b.unchanged += 1;
            batchProcessed.add(id);
            unchanged.push(id);
            return hitOr("none");
          }
          // h
          try {
            await t.savepoint((sp, n) => withLoadContext(ctx, () => source.load(n, doc, ctx, sp)));
          } catch (err) {
            await put(id, doc, describe(err));
            return isQuota(err) ? "hit" : hitOr("none");
          }
          b.written += 1;
          batchProcessed.add(id);
          written.push(id);
          return hitOr("clear");
        };

        for (const [i, ref] of batch.entries()) {
          const signal = await step(i, ref);
          if (breaker === undefined || signal === "none") continue;
          if (signal === "clear") {
            breaker.clear();
            continue;
          }
          breaker.hit();
          if (breaker.tripped) {
            trippedAt = i;
            break;
          }
        }

        // 3: resolve the pending rows of ids written here, or found unchanged
        // (the stored hash matches, so a row left by an earlier run's failure
        // is moot: another writer, such as a push, stored it since). Never an
        // id quarantined in this batch, nor an unchanged id quarantined
        // earlier in this run.
        // Only ids that can have a pending row: in the set read at the
        // start, or quarantined by an earlier batch of this run.
        const mayBePending = (id: string): boolean =>
          pendingIds === null || pendingIds.has(id) || quarantinedThisRun.has(id);
        const writtenIds = new Set(
          written.filter((id) => !quarantinedHere.has(id) && mayBePending(id)),
        );
        const candidates = [
          ...writtenIds,
          ...unchanged.filter(
            (id) => !quarantinedHere.has(id) && !quarantinedThisRun.has(id) && mayBePending(id),
          ),
        ];
        resolvedHere = { written: [], unchanged: [] };
        if (candidates.length > 0) {
          try {
            await t.savepoint(async (sp) => {
              const resolve = (
                await pendingQuarantine(sp, args.quarantine, {
                  job: source.job,
                  externalIds: candidates,
                })
              ).map((p) => p.externalId);
              if (resolve.length > 0) {
                await resolveQuarantine(
                  sp,
                  args.quarantine,
                  { job: source.job, externalIds: resolve },
                  deps.runs,
                );
              }
              for (const id of resolve) {
                (writtenIds.has(id) ? resolvedHere.written : resolvedHere.unchanged).push(id);
              }
            });
          } catch (error) {
            emit({
              type: "runner.resolve_failed",
              job: source.job,
              runId: run.id,
              count: candidates.length,
              error,
            });
          }
        }
        // 4: the cursor of the last ref this batch covered.
        const last = batch[trippedAt === -1 ? batch.length - 1 : trippedAt];
        if (last !== undefined && !backfill) {
          await setCursor(t, args.cursors, source.job, source.cursorOf(last), deps.queueHooks);
        }
        // F7: the transaction's last step.
        await gateIn();
      });
    } catch (error) {
      // P7.6: the batch rolled back; the totals are those before it.
      const kind = lost === undefined ? "batch" : "lost-lock";
      const cause = lost === undefined ? error : lost.error;
      emit({
        type: "runner.batch_rolled_back",
        job: source.job,
        runId: run.id,
        batch: batchNo,
        kind,
        error: cause,
      });
      return settle({ kind, error: cause });
    }
    for (const id of batchProcessed) processed.add(id);
    for (const id of quarantinedHere) quarantinedThisRun.add(id);
    const resolvedIds = [...resolvedHere.written, ...resolvedHere.unchanged];
    for (const id of resolvedIds) pendingIds?.delete(id);
    b.resolved = resolvedIds.length;
    counts.resolved += b.resolved;
    counts.fetched += b.fetched;
    counts.written += b.written;
    counts.unchanged += b.unchanged;
    counts.quarantined += b.quarantined;
    counts.repointed += b.repointed;
    emit({
      type: "runner.batch_committed",
      job: source.job,
      runId: run.id,
      batch: batchNo,
      size: trippedAt === -1 ? batch.length : trippedAt + 1,
      written: b.written,
      unchanged: b.unchanged,
      quarantined: b.quarantined,
      resolved: b.resolved,
    });
    if (b.resolved > 0) {
      emit({
        type: "runner.resolved",
        job: source.job,
        runId: run.id,
        batch: batchNo,
        written: resolvedHere.written,
        unchanged: resolvedHere.unchanged,
      });
    }
    // F6: the batch committed through the tripping ref; the run stops here.
    if (trippedAt !== -1) {
      return settle({
        kind: "quota",
        count: breaker?.count ?? 0,
        externalId: (batch[trippedAt] as R).externalId,
      });
    }
  }

  // P8
  if (refs.length === 0 && listing.nextCursor !== undefined && !backfill) {
    try {
      await gate();
    } catch (error) {
      return settle({ kind: "lost-lock", error });
    }
    try {
      await setCursor(tx.sql, args.cursors, source.job, listing.nextCursor, deps.queueHooks);
    } catch (error) {
      return settle({ kind: "cursor", error });
    }
  }

  // P9
  if (args.beforeSettle !== undefined && balancedCounts(counts)) {
    try {
      await gate();
    } catch (error) {
      return settle({ kind: "lost-lock", error });
    }
    const outcome = await runBeforeSettle(args.beforeSettle, {
      run,
      gate,
      job: source.job,
      mode: args.mode,
      backfill,
      counts,
      emit,
      now: deps.runs.now,
      setReason,
    });
    if (outcome !== undefined) return settle(outcome, BEFORE_SETTLE_PHASE);
  }
  return settle();
}

/** The row's phase for a run the hook failed, so it reads apart from a batch's lost lock. */
const BEFORE_SETTLE_PHASE = "before-settle";

/**
 * Calls the hook with its context and answers the failure to settle with, or
 * undefined. A gate the hook started and that refused, awaited or not, is
 * `lost-lock` whatever the hook did; else a throw is `before-settle`.
 */
async function runBeforeSettle(
  hook: NonNullable<PullArgs<PullRef, PullDoc, unknown>["beforeSettle"]>,
  a: {
    run: Run;
    gate: () => Promise<void>;
    job: string;
    mode: string;
    backfill: boolean;
    counts: PullCounts;
    emit: (e: RunnerEvent) => void;
    now: () => number;
    setReason: (text: string) => void;
  },
): Promise<PullFailure | undefined> {
  const { run, job } = a;
  let open = true;
  /** The hook's gates and override writes, awaited or not: all settle before the run does. */
  const pending: Promise<void>[] = [];
  let lost: { error: unknown } | undefined;
  let overrideFailed: { error: unknown } | undefined;
  const live = (call: string): void => {
    if (!open) {
      throw new RootstockRunnerError(
        "ERR_ROOTSTOCK_RUNNER_INPUT",
        `beforeSettle(): ctx.${call}() called after the hook returned`,
      );
    }
  };
  const ctx: BeforeSettleContext = Object.freeze({
    job,
    mode: a.mode,
    runId: run.id,
    backfill: a.backfill,
    counts: frozenCounts(a.counts),
    override(flag: string) {
      const p = (async () => {
        live("override");
        if (!(await run.recordOverride(flag))) {
          throw new RootstockRunnerError(
            "ERR_ROOTSTOCK_RUNNER_NOT_RUNNING",
            `beforeSettle(): ctx.override(${q(flag)}): the run's row is no longer running`,
          );
        }
      })();
      // Settled before the run is: a write the hook did not await still lands
      // first, and its refusal fails the run as if the hook had thrown it.
      pending.push(
        p.catch((error: unknown) => {
          overrideFailed ??= { error };
        }),
      );
      return p;
    },
    count(name: string, n?: number) {
      live("count");
      if (RUNNER_COUNTERS.has(name)) {
        throw new RootstockRunnerError(
          "ERR_ROOTSTOCK_RUNNER_INPUT",
          `beforeSettle(): ctx.count(${q(name)}): the runner writes that counter itself`,
        );
      }
      run.count(name, n);
    },
    meter(model: string, inTok: number, outTok: number, opts?: { estimated?: boolean }) {
      live("meter");
      run.meter(model, inTok, outTok, opts);
    },
    reason(text: string) {
      live("reason");
      if (typeof text !== "string" || text === "") {
        throw new RootstockRunnerError(
          "ERR_ROOTSTOCK_RUNNER_INPUT",
          `beforeSettle(): ctx.reason() must be a non-empty string — got ${q(text)}`,
        );
      }
      a.setReason(text);
    },
    ensureExclusive() {
      live("ensureExclusive");
      const g = a.gate().catch((error: unknown) => {
        lost ??= { error };
        throw error;
      });
      pending.push(g.catch(() => undefined));
      return g;
    },
  });
  const started = a.now();
  a.emit({ type: "runner.before_settle_started", job, runId: run.id });
  let threw: { error: unknown } | undefined;
  try {
    await hook(ctx);
  } catch (error) {
    threw = { error };
  } finally {
    open = false;
  }
  // A gate or override the hook did not await still counts.
  await Promise.all(pending);
  const failure: PullFailure | undefined =
    lost !== undefined
      ? { kind: "lost-lock", error: lost.error }
      : (threw ?? overrideFailed) !== undefined
        ? { kind: "before-settle", error: (threw ?? overrideFailed)?.error }
        : undefined;
  a.emit({
    type: "runner.before_settle_finished",
    job,
    runId: run.id,
    outcome: failure?.kind ?? "ok",
    ms: Math.max(0, a.now() - started),
    ...((threw ?? overrideFailed) === undefined ? {} : { error: (threw ?? overrideFailed)?.error }),
  });
  return failure;
}

/** The counters `settle` writes; a hook adding to them would inflate the runner's. */
const RUNNER_COUNTERS: ReadonlySet<string> = new Set(["fetched", "repointed"]);

/** A copy of the counts that shares nothing with the live ones. */
const snapshotCounts = (c: PullCounts): PullCounts => ({
  ...c,
  excludedReasons: c.excludedReasons.map((e) => ({ ...e })),
});

/** A snapshot frozen all the way down, for the hook. */
const frozenCounts = (c: PullCounts): Readonly<PullCounts> => {
  const copy = snapshotCounts(c);
  for (const e of copy.excludedReasons) Object.freeze(e);
  Object.freeze(copy.excludedReasons);
  return Object.freeze(copy);
};

/** The run's identity: everything listed is in exactly one bucket. */
const balancedCounts = (c: PullCounts): boolean =>
  c.listed === c.written + c.unchanged + c.quarantined + c.excluded;

const ACTIONS: readonly PlanAction[] = [
  "unchanged",
  "duplicate",
  "new",
  "changed",
  "fetch-failed",
  "id-mismatch",
];

/**
 * Plans a pull (contract §3, §14 F5): list, then per batch skip and fetch
 * exactly as a run would, stop before load and say what each ref would do.
 * Writes nothing: no run row, no cursor, no quarantine. A source with
 * `planLoad` gets each batch's docs that would load inside a READ ONLY
 * transaction, opened after that batch's fetches, that always rolls back.
 */
export async function planPull<R extends PullRef, D extends PullDoc, N>(
  args: PlanArgs<R, D, N>,
  deps: PlanDeps = {},
): Promise<PullPlan> {
  const fn = "planPull";
  if (typeof args !== "object" || args === null) throw input(fn, "args", "must be an object", args);
  checkCommon(fn, args);
  if (args.lock !== undefined) checkLock(fn, args.lock, "lock");
  checkSource(fn, args.source, args.since, false);
  for (const field of ["batchSize", "fetchConcurrency"] as const) {
    const { lo, hi } = PULL_BOUNDS[field];
    if (!intIn(args[field], lo, hi)) {
      throw input(fn, field, `must be an integer in ${lo}–${hi}`, args[field]);
    }
  }
  if (args.maxRefs !== undefined && !intIn(args.maxRefs, REFS.lo, REFS.hi)) {
    throw input(
      fn,
      "maxRefs",
      `must be an integer in ${REFS.lo}–${REFS.hi} when given`,
      args.maxRefs,
    );
  }
  const { tx, source, lock, since } = args;
  const backfill = since !== undefined;
  const gate = lock === undefined ? undefined : (): Promise<void> => lock.ensureExclusive();
  const describe = guardedText(args.describe, messageOf);
  const mismatch = guardedText(args.mismatchReason, defaultMismatchReason);

  await gate?.();
  const stored = backfill
    ? undefined
    : await getCursor(tx.sql, args.cursors, source.job, deps.queueHooks);
  const listing = checkListing<R>(await source.list(stored, since));
  const folded = foldExclusions(listing.excluded);
  if (folded instanceof RootstockRunnerError) throw folded;
  const all = listing.refs;
  const refs = args.maxRefs === undefined ? all : all.slice(0, args.maxRefs);

  // Earlier occurrences that would count: anything but a fetch failure or a mismatch.
  const counted = new Set<string>();
  const items: PlanItem[] = [];
  const planLoad = source.planLoad;

  for (let at = 0; at < refs.length; at += args.batchSize) {
    const batch = refs.slice(at, at + args.batchSize);
    await gate?.();
    const known = await source.existing(batch.map((r) => r.externalId));
    // A duplicate is decided after the fetch (an earlier failed fetch does not count), so
    // classify skip/fetch first and resolve duplicates in order below.
    const klass: Klass[] = batch.map((r) => (skipBeforeFetch(r, known) ? "skip" : "fetch"));
    const fetched = await fetchAll(source, batch, klass, args.fetchConcurrency, gate);

    const toPlan: { item: PlanItem; doc: D }[] = [];
    batch.forEach((ref, i) => {
      const id = ref.externalId;
      if (counted.has(id)) {
        items.push({ externalId: id, action: "duplicate" });
        return;
      }
      if (klass[i] === "skip") {
        counted.add(id);
        items.push({ externalId: id, action: "unchanged" });
        return;
      }
      const got = fetched.get(i) as Fetched<D>;
      if ("error" in got) {
        items.push({ externalId: id, action: "fetch-failed", reason: describe(got.error) });
        return;
      }
      const doc = got.doc;
      if (doc?.externalId !== id) {
        items.push({
          externalId: id,
          action: "id-mismatch",
          reason: mismatch(id, doc?.externalId),
        });
        return;
      }
      counted.add(id);
      if (!known.has(id)) {
        const item: PlanItem = { externalId: id, action: "new" };
        items.push(item);
        toPlan.push({ item, doc });
        return;
      }
      if (unchangedAfterFetch(ref, doc, known)) {
        items.push({ externalId: id, action: "unchanged" });
        return;
      }
      const item: PlanItem = { externalId: id, action: "changed" };
      items.push(item);
      toPlan.push({ item, doc });
    });

    if (planLoad !== undefined && toPlan.length > 0) {
      try {
        await tx.begin(async (t: TxSql<N>) => {
          await t`SET TRANSACTION READ ONLY`;
          for (const p of toPlan) {
            try {
              const detail = await t.savepoint((sp, n) =>
                withLoadContext(PLAN_CTX, () => planLoad.call(source, n, p.doc, PLAN_CTX, sp)),
              );
              if (detail !== undefined) p.item.detail = detail;
            } catch (err) {
              p.item.detail = { error: describe(err) };
            }
          }
          throw new PlanRollback();
        });
      } catch (err) {
        if (!(err instanceof PlanRollback)) throw err;
      }
    }
  }

  const counts = Object.fromEntries(ACTIONS.map((a) => [a, 0])) as Record<PlanAction, number>;
  for (const it of items) counts[it.action] += 1;
  const last = refs[refs.length - 1];
  const wouldStore = backfill
    ? undefined
    : last !== undefined
      ? source.cursorOf(last)
      : listing.nextCursor;
  return {
    job: source.job,
    cursor: { stored, wouldStore },
    listed: all.length + folded.total,
    excluded: folded.total,
    excludedReasons: folded.reasons,
    truncated: refs.length < all.length,
    items,
    counts,
  };
}
