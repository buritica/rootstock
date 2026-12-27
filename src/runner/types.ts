import type { Transactor, TxSql } from "../db/index.ts";
import type { RunLock } from "../lock/index.ts";
import type {
  CursorTable,
  ExtendResult,
  QueueHooks,
  QueueRow,
  QueueSlice,
} from "../queue/index.ts";
import type {
  Breaker,
  FinishResult,
  QuarantineTable,
  RunRow,
  RunsDeps,
  RunsSlice,
} from "../runs/index.ts";

/** What the runner reads from a ref. A source's own ref type extends it. */
export interface PullRef {
  externalId: string;
  /**
   * When the source knows the hash before fetching: enables the skip before fetch.
   * Must be the current hash: a stale one equal to the stored hash skips the doc and
   * resolves its pending quarantine row.
   */
  contentHash?: string;
}

/** What the runner reads from a fetched doc. */
export interface PullDoc {
  externalId: string;
  contentHash: string;
}

/** One reason a listing left records out, and how many. */
export interface Exclusion {
  reason: string;
  count: number;
}

export interface PullListing<R extends PullRef> {
  refs: readonly R[];
  /** Seen and deliberately left out. Each count a non-negative integer; repeated reasons are summed. */
  excluded?: readonly Exclusion[];
  /** Read only when `refs` is empty: the cursor to land (undefined: leave it). */
  nextCursor?: unknown;
}

/**
 * What a source's `load`, `tryRepoint` and `planLoad` may tell the run. In a
 * plan, `meter` and `count` do nothing and `quotaHit` is ignored.
 */
export interface LoadContext {
  /** This doc hit a quota (e.g. a rate limit it absorbed): one breaker hit, the doc still counts as loaded. */
  quotaHit(): void;
  /** Forwards to the run's `meter`; a refusal is an event, never a load failure. */
  meter(model: string, input: number, output: number, opts?: { estimated?: boolean }): void;
  /** Forwards to the run's `count`; a refusal is an event, never a load failure. */
  count(name: string, n?: number): void;
}

export interface PullSource<R extends PullRef, D extends PullDoc, N> {
  /** The runs job, the quarantine job and the cursor name. */
  readonly job: string;
  /** Can `list` honour a backfill window? Absent = no. */
  readonly boundedBackfill?: boolean;
  /**
   * The cursor to store once a batch ending in `ref` commits: a JSON value,
   * monotone in list order. `list(cursorOf(r))` must return every ref that
   * followed `r` in the listing (equal cursors across a boundary need an
   * inclusive `list`). Undefined leaves the stored cursor as it is, for a
   * ref outside the listing's order (a quarantined id re-driven ahead of it)
   * and for every ref of a run that must not move it (the connector host
   * answers undefined for each ref of a sweep). Never answer undefined by
   * accident: the cursor then never moves and nothing signals it.
   */
  cursorOf(ref: R): unknown;
  /** `cursor` is undefined when none is stored, and on a backfill; `since` is given only on a backfill. */
  list(cursor: unknown, since?: Date): Promise<PullListing<R>>;
  /** Called outside any transaction. */
  fetch: (ref: R) => Promise<D>;
  /**
   * The stored hash per external id among `ids`, read outside any
   * transaction. A known id whose hash is null must be loaded again (it never
   * matches); an id absent from the map has no row. Return a hash only for
   * a doc fully loaded: a hash equal to the source's marks the id unchanged,
   * which resolves its pending quarantine row (see `runPull`).
   */
  existing(ids: readonly string[]): Promise<ReadonlyMap<string, string | null>>;
  /**
   * Optional rename hook, inside the batch transaction in its own savepoint. True = treat as
   * unchanged: `load` is not run and the id's pending quarantine row is resolved.
   * `sql` is that savepoint's handle, for code written against rootstock's `Sql` rather than the driver.
   */
  tryRepoint?(native: N, doc: D, ctx: LoadContext, sql: TxSql<N>): Promise<boolean>;
  /**
   * Writes one doc, inside the batch transaction in its own savepoint. A throw quarantines the doc.
   * `sql` is that savepoint's handle (see `tryRepoint`).
   */
  load(native: N, doc: D, ctx: LoadContext, sql: TxSql<N>): Promise<void>;
  /**
   * Optional plan-capable writer: what `load` would do, computed inside a
   * READ ONLY transaction that is always rolled back. Absent: a plan stops
   * before load.
   */
  planLoad?(native: N, doc: D, ctx: LoadContext, sql: TxSql<N>): Promise<unknown>;
  /** Absent or `"batch"`: `load` writes inside the batch transaction. */
  readonly commit?: "batch";
}

/** What an own-commit `load` gets besides the usual context. */
export interface OwnLoadContext extends LoadContext {
  /**
   * The lock's gate: call it as the LAST statement of each of the load's own
   * transactions. A refusal ends the run `lost-lock`, even when the load
   * catches it; let it throw so the transaction rolls back.
   */
  ensureExclusive(): Promise<void>;
}

/**
 * A pull source whose `load` opens its own transactions, for a record too
 * large for one (a document split into thousands of parts). The rules `load`
 * keeps, since a crash can land between any two of its commits:
 *
 * - `existing` answers a hash only for a record fully loaded: the load's
 *   FIRST commit clears the stored hash and its LAST stores the new one. The
 *   clear may be skipped only when a source's hash never returns to an
 *   earlier value (an edit time), since a half-written record then can't
 *   match again;
 * - each of its transactions ends with `ctx.ensureExclusive()`;
 * - running it twice on the same doc is safe.
 */
export interface OwnPullSource<R extends PullRef, D extends PullDoc, N>
  extends Omit<PullSource<R, D, N>, "commit" | "load" | "tryRepoint"> {
  readonly commit: "own";
  /** Not available: a rename claim needs the batch transaction. */
  readonly tryRepoint?: never;
  /**
   * Writes one doc in its own transactions, outside any of the runner's. A
   * throw quarantines the doc; what the load already committed stays.
   */
  load(doc: D, ctx: OwnLoadContext): Promise<void>;
}

/**
 * What `planPull` needs of a source: a pull source whose `load` is optional,
 * so a plan-only source need not stub one. Every `PullSource` is one.
 */
export type PlanSource<R extends PullRef, D extends PullDoc, N> = Omit<
  PullSource<R, D, N>,
  "commit" | "load"
> &
  Partial<Pick<PullSource<R, D, N>, "load">>;

export interface PullDeps {
  /** Passed to startRun, the breaker, quarantine and resolve unchanged. */
  runs: RunsDeps;
  /** Passed to the cursor calls unchanged. */
  queueHooks?: QueueHooks;
  onEvent?: (e: RunnerEvent) => void;
}

export interface PlanDeps {
  /** Passed to the cursor read unchanged. */
  queueHooks?: QueueHooks;
  /** Reserved: a plan emits no runner events today. */
  onEvent?: (e: RunnerEvent) => void;
}

export interface PullArgs<R extends PullRef, D extends PullDoc, N> {
  tx: Transactor<N>;
  runs: RunsSlice;
  quarantine: QuarantineTable;
  /**
   * Where the job's cursor lives. `null`: the run has no cursor (a push or
   * webhook ingest of given refs): none is read or written, whatever
   * `cursorOf` or `nextCursor` say. Explicit, so a forgotten table never
   * silently stops a pull from storing its place.
   */
  cursors: CursorTable | null;
  /** An `OwnPullSource` (`commit: "own"`) loads outside the runner's transactions. */
  source: PullSource<R, D, N> | OwnPullSource<R, D, N>;
  /** A mode the job declares. */
  mode: string;
  /** A backfill window: passed to list, and the cursor is neither read nor written. */
  since?: Date;
  /** Held by the caller, keepalive started by the caller; the runner gates it and never releases it. */
  lock: RunLock;
  /** 1–10 000. With `commit: "own"`, only how many refs `existing` is asked about at a time. */
  batchSize: number;
  /**
   * 1–64: fetches in flight at once within a batch. With `commit: "own"`,
   * records in flight at once, each fetched and then loaded, so records can
   * finish out of listing order; 1 keeps the order.
   */
  fetchConcurrency: number;
  /**
   * Optional quota breaker, one per run: made by `make(deps.runs)`, or, with
   * `breaker`, `consecutiveBreaker(breaker, runs, deps.runs)` (a name `runs`
   * does not declare refuses before any I/O). Give `make` or `breaker`, not
   * both.
   */
  quota?:
    | {
        make: (deps: Pick<RunsDeps, "onEvent">) => Breaker;
        breaker?: never;
        isQuota: (err: unknown) => boolean;
      }
    | {
        /** A breaker the runs slice declares (`runs.breakers`). */
        breaker: string;
        make?: never;
        isQuota: (err: unknown) => boolean;
      };
  /** The row's reason for a failure; default rootstock's text. A throw or a non-string falls back to it. */
  reasonOf?: (f: PullFailure) => string;
  /** An error's text in quarantine reasons and default reasons; default its message. */
  describe?: (err: unknown) => string;
  /** The quarantine reason for a fetched doc carrying another id; default rootstock's text. */
  mismatchReason?: (asked: string, got: unknown) => string;
  afterRun?: (row: RunRow) => void | Promise<void>;
  /**
   * Work that belongs to the run and needs its listing to be over, such as
   * retracting what the source no longer lists. Called once, after every
   * batch committed and the buckets balance, with the lock gated just before,
   * while the row is still running: what it records (an override, a counter,
   * tokens) lands on this run's row. Not called on a failed run. Called on an
   * empty listing too, and on an incremental run whose listing started from a
   * cursor: only the source knows whether its listing covered everything, so
   * a hook that removes what was not listed checks that itself. The hook
   * bounds its own time: one that never resolves keeps the row running and
   * the lock held, and so does a gate or override it started and never
   * awaited (they settle before the run does). `ctx.reason(text)` gives an
   * ok row a reason (what the hook did or declined to do). A throw settles the run
   * failed (`before-settle`), a refused `ctx.ensureExclusive()` settles it
   * `lost-lock`; neither is rethrown. The gate before the hook does not fence
   * the hook's own writes: see `ensureExclusive`.
   */
  beforeSettle?: (ctx: BeforeSettleContext) => void | Promise<void>;
}

/** What `beforeSettle` may read and record. Its calls refuse once the hook has returned. */
export interface BeforeSettleContext {
  readonly job: string;
  readonly mode: string;
  readonly runId: string;
  /** True on a backfill: the listing covered a window, not the whole source. */
  readonly backfill: boolean;
  /** The run's buckets and counters as they will be settled: a frozen copy. */
  readonly counts: Readonly<PullCounts>;
  /**
   * Records an override flag and writes it to the running row at once
   * (`Run.recordOverride`), so a run killed mid-hook still shows it. Await it
   * before the act the flag allows. Rejects on a bad flag, a database error,
   * or a row no longer running: then do not act. A rejected override fails
   * the run (`before-settle`) even when the hook catches it or never awaits it.
   */
  override(flag: string): Promise<void>;
  /**
   * Adds n (default 1) to a counter on the run row (`Run.count`). Unlike a
   * load's `ctx.count`, a bad name or n throws, and so do the runner's own
   * counters (`fetched`, `repointed`): what the hook records is the reason it
   * exists.
   */
  count(name: string, n?: number): void;
  /** Adds tokens for a model to the run row (`Run.meter`). A bad call throws. */
  meter(model: string, input: number, output: number, opts?: { estimated?: boolean }): void;
  /**
   * The text the row's `reason` gets when the run settles ok, such as why
   * the hook declined its work (the row reads `ok`, with a reason). Last call
   * wins. A run the runner settles failed carries its failure's reason and
   * drops this text. One exception: when `runs` itself fails a run the runner
   * settled ok, on its identity check (the accounting never landed), the row
   * reads `<identity text>; <this text>`. The runner never settles `refused`.
   * Throws on a text that is not a non-empty string. Stored as `runs` stores any reason: NUL replaced, cut
   * to the slice's `maxReasonChars`.
   */
  reason(text: string): void;
  /**
   * The lock's gate. A refusal settles the run `lost-lock`, even when the hook
   * catches it or never awaits it. The gate before the hook does not fence
   * the hook's own writes: call this inside the hook's transaction, just
   * before it commits, as the runner does for a batch.
   */
  ensureExclusive(): Promise<void>;
}

export type PullFailure =
  | { kind: "options"; field: "batchSize" | "fetchConcurrency"; value: unknown }
  | { kind: "list"; error: unknown }
  | { kind: "lost-lock"; error: unknown }
  | { kind: "batch"; error: unknown }
  | { kind: "quota"; count: number; externalId: string }
  | { kind: "cursor"; error: unknown }
  | { kind: "threw"; error: unknown }
  /** `beforeSettle` threw (a lock refused at its `ensureExclusive` is `lost-lock`). */
  | { kind: "before-settle"; error: unknown }
  /** Settled with no failure of the runner's own but the buckets do not balance; `runs` writes the reason. */
  | { kind: "identity" };

/** The run's buckets and counters, as they stood when it settled. */
export interface PullCounts {
  /** refs + excluded: everything the source observed. */
  listed: number;
  fetched: number;
  written: number;
  unchanged: number;
  quarantined: number;
  excluded: number;
  /** Folded: one entry per reason, in first-seen order. */
  excludedReasons: readonly Exclusion[];
  /** Subset of `unchanged`: a rename hook claimed the doc. */
  repointed: number;
  /**
   * Pending quarantine rows this run resolved (ids written, or found
   * unchanged, by a committed batch). Not part of `listed`'s balance: a row
   * resolves for a ref already counted as written or unchanged.
   */
  resolved: number;
}

export interface PullReport extends PullCounts {
  job: string;
  mode: string;
  runId: string;
  status: "ok" | "failed";
  /** Absent when ok. */
  failure?: PullFailure;
  /** The settle's result from `runs`. */
  finish: FinishResult;
}

export interface PlanArgs<R extends PullRef, D extends PullDoc, N> {
  tx: Transactor<N>;
  cursors: CursorTable;
  /** `load` is not called by a plan, so it is optional here. */
  source: PlanSource<R, D, N>;
  since?: Date;
  /** Optional: when given, gated before the listing, before each batch and before each fetch. */
  lock?: RunLock;
  /** 1–10 000: refs planned per batch (docs are dropped after their batch). */
  batchSize: number;
  /** 1–64. */
  fetchConcurrency: number;
  /** 1–1 000 000: plan only the listing's first `maxRefs` refs (`truncated` says so). */
  maxRefs?: number;
  /** As PullArgs. */
  describe?: (err: unknown) => string;
  mismatchReason?: (asked: string, got: unknown) => string;
}

export type PlanAction =
  "unchanged" | "duplicate" | "new" | "changed" | "fetch-failed" | "id-mismatch";

export interface PlanItem {
  externalId: string;
  action: PlanAction;
  /** fetch-failed: the fetch error's message; id-mismatch: the mismatch text. */
  reason?: string;
  /** planLoad's answer, for new and changed, when the source declares it. */
  detail?: unknown;
}

export interface PullPlan {
  job: string;
  /** `stored`: undefined when none is stored or on a backfill. `wouldStore`: undefined when nothing would be written. */
  cursor: { stored: unknown; wouldStore: unknown };
  listed: number;
  excluded: number;
  excludedReasons: readonly Exclusion[];
  /** True when `maxRefs` cut the listing; `listed` still counts the whole listing. */
  truncated: boolean;
  /** One per planned ref, in list order. */
  items: readonly PlanItem[];
  counts: Readonly<Record<PlanAction, number>>;
}

export interface DrainOutcome {
  /** Live parts this row archived: what the cap counts. */
  archived?: number;
  /** The row was outside the corpus: acked, counted, never retried. */
  excluded?: boolean;
}

/** What the drain needs of a lock: a RunLock satisfies it. */
export interface DrainLock {
  ensureExclusive(): Promise<void>;
  startKeepalive(): void;
  stopKeepalive(): void;
  release(): Promise<void>;
}

export interface DrainContext<T> {
  readonly source: string;
  /** The consumer's record for this source's drain (what `record.start` returned), or null. */
  readonly record: T | null;
  /** The lock's gate. */
  ensureExclusive(): Promise<void>;
  /** Extends this row's claim (queue Q8); the drain never calls it on its own. */
  extend(): Promise<ExtendResult>;
}

export interface DrainSource<T> {
  /** The queue source. */
  source: string;
  /** For the consumer's `acquire` and the skipped-locked event. */
  lockName: string;
  /** Absent: the source is in scope but has no handler; it is never claimed. */
  handle?: (row: QueueRow, ctx: DrainContext<T>) => Promise<DrainOutcome>;
}

export type HeldWhy = "capped" | "interrupted" | "aborted";

export type DrainFailure =
  | { kind: "fatal"; error: unknown }
  | { kind: "capped"; archived: number; cap: number; jammed: boolean; leftClaimed: number }
  | { kind: "interrupted"; jammed: boolean; leftClaimed: number }
  | { kind: "jammed"; leftClaimed: number }
  | { kind: "all-failed"; handled: number }
  | { kind: "dead"; dead: number }
  | { kind: "queue"; error: unknown };

export interface SourceDrain {
  source: string;
  handled: number;
  acked: number;
  failed: number;
  archived: number;
  excluded: number;
  dead: number;
  skippedLocked: 0 | 1;
  contended: number;
  jammed: number;
}

export interface DrainRecord<T, L extends DrainLock = RunLock> {
  /** After a claim returned rows; null = no record (the drain goes on). */
  start(lock: L, source: string): Promise<T | null>;
  /** Once per started source, on every path. */
  settle(record: T | null, s: { drain: SourceDrain; failure?: DrainFailure }): Promise<void>;
}

export interface DrainInput<T, L extends DrainLock = RunLock> {
  tx: Transactor;
  queue: QueueSlice;
  /** In drain order. */
  sources: readonly DrainSource<T>[];
  worker: string;
  /** A positive integer; `claim` clamps it to the slice's maxClaimLimit. */
  limit: number;
  /** 1–1 000 000: parts this drain may archive before it stops. */
  maxArchivals: number;
  /** 1–1 000 000: rows handled before "every one failed" reads as an outage. */
  minRowsForAllFailed: number;
  /** 1–1 000 000: contended acks or fails in a row before the drain stops touching the queue. */
  contendedBrake: number;
  /** Takes the source's lock without waiting; a refusal `isHeld` recognises skips the source. */
  acquire(source: DrainSource<T>): Promise<L>;
  isHeld(err: unknown): boolean;
  /** A handler error that dooms the rest of the drain (a lost lock). A throw here reads as fatal. */
  isFatal(err: unknown): boolean;
  /** The error class `fail` stores for a handler's throw; a throw or an empty answer reads as "Error". */
  errorClassOf(err: unknown): string;
  /** The error class `fail` stores for a row claimed but never handled. */
  heldClass: Readonly<Record<HeldWhy, string>>;
  /** Parts a throwing handler archived before it threw; default 0. */
  archivedBefore?: (err: unknown) => number;
  /** Asked between rows and between sources. */
  interrupted(): boolean;
  record: DrainRecord<T, L>;
}

export interface DrainReport {
  worker: string;
  /** 0 clean, 1 page. */
  status: 0 | 1;
  drains: readonly SourceDrain[];
  archived: number;
}

export interface DrainDeps {
  /** Passed to claim, ack, fail and extendClaim unchanged. */
  queueHooks?: QueueHooks;
  onEvent?: (e: RunnerEvent) => void;
}

export type RunnerEvent =
  | { type: "runner.pull_started"; job: string; runId: string; mode: string; backfill: boolean }
  | {
      type: "runner.batch_committed";
      job: string;
      runId: string;
      batch: number;
      size: number;
      written: number;
      unchanged: number;
      quarantined: number;
      /** Pending quarantine rows this batch resolved. */
      resolved: number;
    }
  | {
      /**
       * After a batch commits, the pending quarantine rows it resolved and
       * why: `written` ids were loaded by this batch, `unchanged` ids were
       * found matching what is stored (skipped, repointed, or equal after
       * the fetch). Absent when the batch resolved none.
       */
      type: "runner.resolved";
      job: string;
      runId: string;
      batch: number;
      written: readonly string[];
      unchanged: readonly string[];
    }
  | {
      type: "runner.batch_rolled_back";
      job: string;
      runId: string;
      batch: number;
      kind: "batch" | "lost-lock";
      error: unknown;
    }
  | {
      type: "runner.repoint_failed";
      job: string;
      runId: string;
      externalId: string;
      error: unknown;
    }
  | { type: "runner.resolve_failed"; job: string; runId: string; count: number; error: unknown }
  | {
      type: "runner.settle_refused";
      job: string;
      runId: string;
      call: "account" | "count" | "meter";
      error: unknown;
    }
  | { type: "runner.before_settle_started"; job: string; runId: string }
  | {
      type: "runner.before_settle_finished";
      job: string;
      runId: string;
      outcome: "ok" | "before-settle" | "lost-lock";
      ms: number;
      /** What the hook threw, also when the lock's refusal decided the outcome. */
      error?: unknown;
    }
  | {
      type: "runner.pull_finished";
      job: string;
      runId: string;
      status: "ok" | "failed";
      failure: PullFailure["kind"] | null;
      /** Whether the settle wrote the run row (`finish.written`). */
      recorded: boolean;
      /**
       * The `beforeSettle` hook's `ctx.reason`, present only when the run
       * settled ok, the hook set one, and the row was written with it.
       * Absent otherwise (a failure's reason is on the row, not here).
       */
      reason?: string;
    }
  | { type: "drain.no_handler"; source: string }
  | {
      /**
       * Emitted once, at the first source left undrained. A stop recorded at
       * the last source's teardown (e.g. its release failed) has no later
       * source to name, so no `drain.sources_stopped` follows it; the
       * `drain.release_failed` event and `drain.done`'s status 1 still do.
       */
      type: "drain.sources_stopped";
      source: string;
      /** `release-failed`: the previous source's lock teardown threw (`drain.release_failed`). */
      reason: "archival-cap" | "queue-jammed" | "release-failed" | "interrupted";
      /** Only with `release-failed`: the source whose lock teardown threw. Absent otherwise. */
      after?: string;
    }
  | { type: "drain.skipped_locked"; source: string; lockName: string }
  | { type: "drain.empty"; source: string }
  | { type: "drain.interrupted"; source: string; handled: number; remaining: number }
  | {
      type: "drain.row_failed";
      source: string;
      key: string;
      kind: string;
      attempts: number | null;
      archivedBefore: number;
      error: unknown;
    }
  | { type: "drain.row_contended"; source: string; key: string; operation: "ack" | "fail" }
  | { type: "drain.archival_cap"; source: string; archived: number; cap: number; remaining: number }
  | { type: "drain.queue_jammed"; source: string; unprocessed: number; leftClaimed: number }
  | { type: "drain.all_failed"; source: string; handled: number }
  | { type: "drain.dead_lettered"; source: string; dead: number }
  | { type: "drain.aborted"; source: string; error: unknown }
  | { type: "drain.failed"; source: string; error: unknown }
  | { type: "drain.settle_failed"; source: string; error: unknown }
  | { type: "drain.release_failed"; source: string; error: unknown }
  | {
      type: "drain.done";
      worker: string;
      status: 0 | 1;
      archived: number;
      drains: readonly SourceDrain[];
    };
