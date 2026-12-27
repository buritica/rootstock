/**
 * The connector host: a connector and a loader run under the pull runner
 * (`runPull`), with the run's listing-safety pipeline in `beforeSettle`, an
 * optional outage breaker shared across runs, sweeps and quarantine
 * re-drives. The runner keeps what it owns (the run row, batches, the skip
 * before fetch, quarantine, the cursor); the host adds what a connector says
 * about its listing.
 */
import type { Transactor } from "../db/index.ts";
import { safeHook } from "../internal/slice.ts";
import type { RunLock } from "../lock/index.ts";
import type { CursorTable } from "../queue/index.ts";
import {
  type BeforeSettleContext,
  type OwnPullSource,
  type PullArgs,
  type PullDeps,
  type PullDoc,
  type PullRef,
  type PullReport,
  type PullSource,
  planPull,
  RootstockRunnerError,
  runPull,
} from "../runner/index.ts";
import { pendingQuarantine, type QuarantineTable, type RunsSlice } from "../runs/index.ts";
import type { ReconcileCounts } from "./archival.ts";
import {
  type Connector,
  type ConnectorListing,
  decideListing,
  FAILURE_KINDS,
  type FailureKind,
  type ListingDecision,
  type ListingPolicy,
  type ListMode,
  type Loader,
  type LoaderBase,
  type LoaderRun,
  type LoaderSession,
  type OutageBreaker,
  type OutageState,
  type OwnLoader,
  type OwnLoaderSession,
} from "./connector.ts";

export interface ConnectorRunArgs<Ref extends PullRef, Doc extends PullDoc, N> {
  /** The runs job, quarantine job and cursor name: carry the instance (`rows:<db>`). */
  readonly job: string;
  /** A mode the job declares. */
  readonly mode: string;
  /** Default `"incremental"`. A sweep lists from no cursor and stores none. */
  readonly listMode?: ListMode;
  readonly connector: Connector<Ref, Doc>;
  /** An `OwnLoader` writes each record in its own transactions (`docs/connectors.md`). */
  readonly loader: Loader<Doc, N> | OwnLoader<Doc>;
  /** Absent: nothing is archived. Present: the loader must have `held` and `applyArchival`. */
  readonly policy?: ListingPolicy;
  readonly tx: Transactor<N>;
  readonly runs: RunsSlice;
  readonly quarantine: QuarantineTable;
  readonly cursors: CursorTable;
  readonly lock: RunLock;
  readonly batchSize: number;
  readonly fetchConcurrency: number;
  readonly quota?: PullArgs<Ref, Doc, N>["quota"];
  /**
   * Shared across runs (instances of one app run). Tripped: fetches stop,
   * listing safety is skipped, and the cursor holds (no batch stores one once
   * it has stopped), so the next run lists the skipped refs again.
   */
  readonly outage?: OutageBreaker;
  /**
   * Retry the job's pending quarantine ids ahead of the listing, through
   * `connector.refOf` (ids the listing already holds are left to it). `true`
   * caps at 1,000; `max` caps how many, oldest failure first. Default off.
   * Rides along a listing that has refs: an empty listing re-drives nothing,
   * so its `nextCursor` still lands. An id `refOf` throws on, answers null
   * for, or answers another id for is skipped this run (it stays pending).
   */
  readonly redrive?: boolean | { readonly max: number };
  readonly describe?: PullArgs<Ref, Doc, N>["describe"];
  readonly reasonOf?: PullArgs<Ref, Doc, N>["reasonOf"];
  readonly mismatchReason?: PullArgs<Ref, Doc, N>["mismatchReason"];
  readonly afterRun?: PullArgs<Ref, Doc, N>["afterRun"];
  /** Listing safety's clock. Default `deps.runs.now`. */
  readonly now?: () => number;
  /**
   * After listing safety decided and `applyArchival` wrote what the decision
   * allows (`applied`, null when it had nothing to write). A refused pass
   * still applies: evidence `gone` unless the brake counted it, and park and
   * unpark on an all-vanished refusal. Default: a refusal fails the run
   * (`onRefused: "fail"`) or sets the row's reason (`"note"`). Given, the
   * hook owns that: a throw fails the run.
   */
  readonly onDecision?: (
    d: ListingDecision,
    applied: ReconcileCounts | null,
    ctx: BeforeSettleContext,
  ) => void | Promise<void>;
  /**
   * After a fetch threw and the breaker heard it (so a trip is already
   * recorded): the app's log line. Not called for a ref skipped by a tripped
   * breaker. A throw here is ignored.
   */
  readonly onFetchError?: (ref: Ref, err: unknown, kind: FailureKind) => void;
  /** When the breaker has tripped. Default: the run fails (`OutageStoppedError`). */
  readonly onOutage?: (s: OutageState, ctx: BeforeSettleContext) => void | Promise<void>;
}

export interface ConnectorReport extends PullReport {
  /** The listing's completeness, when the run listed. */
  readonly complete?: true | { readonly complete: false; readonly reason: string };
  /** Listing safety's decision, when it ran. */
  readonly decision?: ListingDecision;
  /** What `applyArchival` wrote, when it ran. */
  readonly applied?: ReconcileCounts;
  /** Re-driven quarantine ids put ahead of the listing. */
  readonly redriven: number;
  /**
   * Pending ids re-drive skipped this run because `refOf` threw, answered
   * null or answered another id. Their rows stay pending.
   */
  readonly redriveSkipped: number;
  /** The breaker as the run ended, when one was given. */
  readonly outage?: OutageState;
}

type RefusedDecision = ListingDecision & {
  readonly refused: NonNullable<ListingDecision["refused"]>;
};

const isRefused = (d: ListingDecision): d is RefusedDecision => d.refused !== undefined;

/**
 * A refused listing-safety pass under `onRefused: "fail"`. The message says
 * what the refused pass still wrote (`decision.apply`), which the host
 * applied before raising it.
 */
export class ListingRefusedError extends Error {
  override readonly name = "ListingRefusedError";
  readonly decision: RefusedDecision;
  constructor(decision: RefusedDecision) {
    const r = decision.refused;
    const { gone, park, unpark } = decision.apply;
    const wrote = [
      gone.length > 0 ? `archived ${gone.length} ids the source reported gone` : "",
      park.length > 0 ? `parked ${park.length}` : "",
      unpark.length > 0 ? `unparked ${unpark.length}` : "",
    ].filter((x) => x !== "");
    super(
      `listing safety refused the pass (${r.reason}): would archive ${r.planned} of ${r.held} held; ${
        wrote.length === 0 ? "nothing was archived" : `${wrote.join(", ")}; refused the rest`
      }`,
    );
    this.decision = decision;
  }
}

/** The breaker tripped: the run archived nothing and fails. */
export class OutageStoppedError extends Error {
  override readonly name = "OutageStoppedError";
  readonly state: OutageState;
  constructor(state: OutageState) {
    super(
      `outage: ${state.streak} failed reads in a row (tripped in ${state.trippedBy}); listing safety skipped`,
    );
    this.state = state;
  }
}

/** The runner input error; `ingestRefs` shares it. */
export const bad = (field: string, what: string, value: unknown, fn = "runConnector") =>
  new RootstockRunnerError(
    "ERR_ROOTSTOCK_RUNNER_INPUT",
    `${fn}(): ${field} ${what} — got ${String(value)}`,
  );

/** The loader checks `runConnector`, `planConnector` and `ingestRefs` share; no I/O. */
export function checkLoaderFits(
  fn: string,
  connector: Pick<Connector, "hashRule" | "confirm">,
  loader: Pick<LoaderBase, "hashRule" | "held" | "applyArchival">,
  policy: ListingPolicy | undefined,
): void {
  if (loader?.hashRule !== undefined && loader.hashRule?.name !== connector?.hashRule?.name) {
    throw bad(
      "loader.hashRule",
      `must name the connector's rule (${connector?.hashRule?.name})`,
      loader.hashRule?.name,
      fn,
    );
  }
  if (
    policy !== undefined &&
    (typeof loader?.held !== "function" || typeof loader.applyArchival !== "function")
  ) {
    throw bad("loader", "must have held and applyArchival when a policy is given", "missing", fn);
  }
  if (policy?.confirm === true && typeof connector?.confirm !== "function") {
    throw bad("policy.confirm", "needs a connector with confirm", "no confirm", fn);
  }
}

/** A sweep stores no cursor: its listing's `nextCursor` is dropped. */
function forMode<Ref extends PullRef>(
  got: ConnectorListing<Ref>,
  refs: readonly Ref[],
  listMode: ListMode,
): ConnectorListing<Ref> {
  const { nextCursor, ...rest } = got;
  return listMode === "sweep" || nextCursor === undefined
    ? { ...rest, refs }
    : { ...rest, refs, nextCursor };
}

function checkListingFacts(
  l: ConnectorListing<PullRef>,
  capabilities: Connector<PullRef, PullDoc>["capabilities"],
): void {
  const c: unknown = l?.complete;
  const ok =
    c === true ||
    (typeof c === "object" &&
      c !== null &&
      "complete" in c &&
      c.complete === false &&
      "reason" in c &&
      typeof c.reason === "string" &&
      c.reason !== "");
  if (!ok) throw bad("connector.list", "must say complete: true | { complete: false, reason }", c);
  if (c === true && capabilities.canBeComplete === false) {
    throw bad("connector.list", "said complete: true, but capabilities.canBeComplete is false", c);
  }
  const p: unknown = l.present;
  if (
    p !== undefined &&
    !(
      typeof p === "object" &&
      p !== null &&
      typeof (p as { has?: unknown }).has === "function" &&
      typeof (p as { size?: unknown }).size === "number" &&
      typeof (p as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function"
    )
  ) {
    throw bad("connector.list", "present must be a set (has, size, iterable) when given", p);
  }
  if (l.gone !== undefined && !Array.isArray(l.gone)) {
    throw bad("connector.list", "gone must be an array when given", l.gone);
  }
  if (l.empty !== undefined && l.empty !== "declared") {
    throw bad("connector.list", 'empty must be "declared" when given', l.empty);
  }
}

/** The connector's classifier, `transient` when it is missing, throws or answers an unknown kind. */
export function classifyOf(c: Pick<Connector, "classify">): (err: unknown) => FailureKind {
  return (err) => {
    if (c.classify === undefined) return "transient";
    try {
      const k = c.classify(err);
      return FAILURE_KINDS.includes(k) ? k : "transient";
    } catch {
      return "transient";
    }
  };
}

type Opened<Doc, N> =
  | { readonly commit: "batch"; readonly session: LoaderSession<Doc, N> }
  | { readonly commit: "own"; readonly session: OwnLoaderSession<Doc> };

type CommonSource<Ref extends PullRef, Doc extends PullDoc, N> = Omit<
  PullSource<Ref, Doc, N>,
  "commit" | "load" | "tryRepoint" | "planLoad"
>;

function batchSource<Ref extends PullRef, Doc extends PullDoc, N>(
  common: CommonSource<Ref, Doc, N>,
  session: LoaderSession<Doc, N>,
  took: (id: string) => void,
): PullSource<Ref, Doc, N> {
  const tryRepoint = session.tryRepoint?.bind(session);
  return {
    ...common,
    async load(native, doc, ctx, sql) {
      await session.load(doc, ctx, { sql, native });
      took(doc.externalId);
    },
    ...(tryRepoint === undefined
      ? {}
      : {
          async tryRepoint(native, doc, ctx, sql) {
            const claimed = await tryRepoint(doc, ctx, { sql, native });
            if (claimed === true) took(doc.externalId);
            return claimed;
          },
        }),
  };
}

function ownSource<Ref extends PullRef, Doc extends PullDoc, N>(
  common: CommonSource<Ref, Doc, N>,
  session: OwnLoaderSession<Doc>,
  settle: (committed: boolean, ids: readonly string[]) => void,
): OwnPullSource<Ref, Doc, N> {
  return {
    ...common,
    commit: "own",
    async load(doc, ctx) {
      let committed = false;
      try {
        await session.load(doc, ctx);
        committed = true;
      } finally {
        settle(committed, [doc.externalId]);
      }
    },
  };
}

/**
 * Runs a connector into a loader (`docs/connectors.md`). Per batch the runner
 * skips, fetches, loads and quarantines as `runPull` does; after the last
 * batch, under the lock, listing safety runs over the loader's `held`
 * (unless the breaker tripped or no policy was given). The loader's session
 * hears each batch's outcome (`settled`), after the app's `deps.onEvent`
 * heard the batch event; the run awaits a pending `settled` before it
 * returns. A `settled` throw or rejection is ignored: it changes neither the
 * run nor the report. With an own-commit loader (`commit: "own"`) records go
 * one by one through `fetchConcurrency` workers, `settled` hears each load,
 * and the breaker's "in a row" is by the order fetches finish.
 */
export async function runConnector<Ref extends PullRef, Doc extends PullDoc, N>(
  a: ConnectorRunArgs<Ref, Doc, N>,
  deps: PullDeps,
): Promise<ConnectorReport> {
  const { connector, loader } = a;
  const listMode = a.listMode ?? "incremental";
  if (listMode !== "incremental" && listMode !== "sweep")
    throw bad("listMode", "must be incremental or sweep", listMode);
  if (connector?.surface !== loader?.surface) {
    throw bad(
      "loader.surface",
      `must match the connector's (${connector?.surface})`,
      loader?.surface,
    );
  }
  const commit: unknown = loader.commit;
  if (commit !== "batch" && commit !== "own")
    throw bad("loader.commit", 'must be "batch" or "own"', commit);
  if (loader.maxBatch !== undefined && a.batchSize > loader.maxBatch) {
    throw bad(
      "batchSize",
      `must be at most the loader's maxBatch (${loader.maxBatch})`,
      a.batchSize,
    );
  }
  checkLoaderFits("runConnector", connector, loader, a.policy);
  const redriveMax =
    a.redrive === undefined || a.redrive === false ? 0 : a.redrive === true ? 1_000 : a.redrive.max;
  if (!Number.isInteger(redriveMax) || redriveMax < 0)
    throw bad("redrive.max", "must be a non-negative integer", redriveMax);
  if (redriveMax > 0 && typeof connector.refOf !== "function") {
    throw bad("redrive", "needs connector.refOf", "absent");
  }
  const classify = classifyOf(connector);
  const now = a.now ?? deps.runs.now;

  let listing: ConnectorListing<Ref> | null = null;
  let runId = "";
  const run: LoaderRun = {
    job: a.job,
    mode: a.mode,
    listMode,
    get runId() {
      return runId;
    },
    get listing() {
      return listing;
    },
  };
  const opened: Opened<Doc, N> =
    loader.commit === "own"
      ? { commit: "own", session: loader.open(run) }
      : { commit: "batch", session: loader.open(run) };
  /** Ids loaded or claimed since the last batch settled. */
  let inFlight: string[] = [];
  /** `settled` calls still running, awaited before the run returns. */
  const settling: Promise<unknown>[] = [];
  const redriven = new Set<string>();
  let redriveSkipped = 0;
  let decision: ListingDecision | undefined;
  let applied: ReconcileCounts | undefined;

  const settle = (committed: boolean, ids: readonly string[]): void => {
    const { session } = opened;
    if (session.settled === undefined) return;
    try {
      settling.push(Promise.resolve(session.settled({ committed, ids })).catch(() => undefined));
    } catch {
      // Ignored: the batch already committed or rolled back.
    }
  };
  const settleBatch = (committed: boolean): void => {
    if (opened.commit === "own") return;
    const ids = [...new Set(inFlight)];
    inFlight = [];
    settle(committed, ids);
  };

  const common: CommonSource<Ref, Doc, N> = {
    job: a.job,
    // A sweep never moves the cursor; a re-driven ref sits outside the listing's order.
    // Once the breaker has stopped, the cursor holds: the refs it skipped are listed again.
    cursorOf: (ref) =>
      listMode === "sweep" || redriven.has(ref.externalId) || a.outage?.state.stopped
        ? undefined
        : connector.cursorOf(ref),
    async list(cursor) {
      const got = await connector.list(listMode === "sweep" ? undefined : cursor, listMode);
      checkListingFacts(got, connector.capabilities);
      listing = got;
      let refs: readonly Ref[] = got.refs;
      // Re-drive rides along a listing with refs, so an empty one still lands its nextCursor.
      if (redriveMax > 0 && refs.length > 0) {
        const listed = new Set(refs.map((r) => r.externalId));
        const refOf = connector.refOf as NonNullable<typeof connector.refOf>;
        // ponytail: ids refOf can't ref stay pending and hold the oldest slots of the window; revisit when a job's pending rows pass the window (max)
        const pending = (await pendingQuarantine(a.tx.sql, a.quarantine, { job: a.job }))
          .map((p) => p.externalId)
          .filter((id) => !listed.has(id))
          .slice(0, redriveMax);
        const extra: Ref[] = [];
        for (const id of pending) {
          let ref: Ref | null;
          try {
            ref = await refOf(id);
          } catch {
            redriveSkipped++;
            continue;
          }
          // Null, or a ref for another id: skipped this run, the row stays pending.
          if (ref?.externalId !== id) {
            redriveSkipped++;
            continue;
          }
          redriven.add(id);
          extra.push(ref);
        }
        refs = [...extra, ...refs];
      }
      return forMode(got, refs, listMode);
    },
    fetch: async (ref) => {
      a.outage?.before();
      // A re-driven id failed before and may fail every time: it never feeds the
      // breaker, or a head of such ids would trip it before any listed ref ran.
      const breaker = redriven.has(ref.externalId) ? undefined : a.outage;
      try {
        const doc = await connector.fetch(ref);
        breaker?.outcome(a.job, ref.externalId, "ok");
        return doc;
      } catch (err) {
        const kind = classify(err);
        breaker?.outcome(a.job, ref.externalId, kind, err);
        try {
          a.onFetchError?.(ref, err, kind);
        } catch {
          // The app's log line never changes the run.
        }
        throw err;
      }
    },
    existing: (ids) => opened.session.existing(ids),
  };
  const source =
    opened.commit === "own"
      ? ownSource<Ref, Doc, N>(common, opened.session, settle)
      : batchSource<Ref, Doc, N>(common, opened.session, (id) => inFlight.push(id));

  const report = await runPull<Ref, Doc, N>(
    {
      tx: a.tx,
      runs: a.runs,
      quarantine: a.quarantine,
      cursors: a.cursors,
      source,
      mode: a.mode,
      lock: a.lock,
      batchSize: a.batchSize,
      fetchConcurrency: a.fetchConcurrency,
      ...(a.quota === undefined ? {} : { quota: a.quota }),
      ...(a.describe === undefined ? {} : { describe: a.describe }),
      ...(a.reasonOf === undefined ? {} : { reasonOf: a.reasonOf }),
      ...(a.mismatchReason === undefined ? {} : { mismatchReason: a.mismatchReason }),
      ...(a.afterRun === undefined ? {} : { afterRun: a.afterRun }),
      beforeSettle: async (ctx) => {
        if (a.outage?.state.stopped) {
          const s = a.outage.state;
          if (a.onOutage !== undefined) return a.onOutage(s, ctx);
          throw new OutageStoppedError(s);
        }
        if (a.policy === undefined || listing === null) return;
        const policy = a.policy;
        const held = await (loader.held as NonNullable<LoaderBase["held"]>)();
        decision = await decideListing({
          held,
          listing,
          policy,
          nowMs: now(),
          ...(policy.confirm === true && connector.confirm !== undefined
            ? {
                confirm: (id: string) =>
                  (connector.confirm as NonNullable<typeof connector.confirm>)(id),
              }
            : {}),
        });
        let wrote: ReconcileCounts | null = null;
        // Recorded before the act it allows.
        if (decision.overridden && policy.override !== undefined) {
          await ctx.override(policy.override.flag);
        }
        // ponytail: the host counts nothing on the run row (apps count in onDecision); add host counters if an archival goes unexplained on a row
        if (hasWrites(decision)) {
          const apply = loader.applyArchival as NonNullable<LoaderBase["applyArchival"]>;
          wrote = await apply(decision.apply, { ensureExclusive: () => ctx.ensureExclusive() });
          applied = wrote;
        }
        if (a.onDecision !== undefined) return a.onDecision(decision, wrote, ctx);
        if (isRefused(decision)) {
          if ((policy.onRefused ?? "fail") === "fail") throw new ListingRefusedError(decision);
          ctx.reason(new ListingRefusedError(decision).message);
        }
      },
    },
    {
      ...deps,
      onEvent: (e) => {
        if (e.type === "runner.pull_started") runId = e.runId;
        // The app hears the batch first: a failing `settled` never hides it.
        safeHook(deps.onEvent, e);
        if (e.type === "runner.batch_committed") settleBatch(true);
        if (e.type === "runner.batch_rolled_back") settleBatch(false);
      },
    },
  );
  await Promise.all(settling);
  const l = listing as ConnectorListing<Ref> | null;
  return {
    ...report,
    ...(l === null ? {} : { complete: l.complete }),
    ...(decision === undefined ? {} : { decision }),
    ...(applied === undefined ? {} : { applied }),
    redriven: redriven.size,
    redriveSkipped,
    ...(a.outage === undefined ? {} : { outage: a.outage.state }),
  };
}

function hasWrites(d: ListingDecision): boolean {
  const x = d.apply;
  return x.park.length + x.unpark.length + x.archive.length + x.gone.length > 0;
}

export interface ConnectorPlan {
  /** The runner's plan of the batches (what would be skipped, fetched, written). */
  readonly pull: Awaited<ReturnType<typeof planPull>>;
  readonly complete: true | { readonly complete: false; readonly reason: string };
  /** Listing safety's arithmetic, confirm skipped; absent without a policy. */
  readonly decision?: ListingDecision;
}

/**
 * What `runConnector` would do, writing nothing: the runner's plan of the
 * connector's own listing plus listing safety's arithmetic (planned, held,
 * refusals). Not modelled: re-drive, the outage breaker, and confirm
 * (`connector.confirm` is never called, so `decision.apply.archive` is before
 * confirm).
 */
export async function planConnector<Ref extends PullRef, Doc extends PullDoc, N>(
  a: Pick<
    ConnectorRunArgs<Ref, Doc, N>,
    | "job"
    | "listMode"
    | "connector"
    | "loader"
    | "policy"
    | "tx"
    | "cursors"
    | "batchSize"
    | "fetchConcurrency"
  > & { readonly now: () => number; readonly lock?: RunLock; readonly maxRefs?: number },
): Promise<ConnectorPlan> {
  const listMode = a.listMode ?? "incremental";
  checkLoaderFits("planConnector", a.connector, a.loader, a.policy);
  let listing: ConnectorListing<Ref> | null = null;
  const { loader } = a;
  const planRun: LoaderRun = {
    job: a.job,
    runId: "",
    mode: "plan",
    listMode,
    get listing() {
      return listing;
    },
  };
  let existing: LoaderSession<Doc, N>["existing"];
  let planLoad: PullSource<Ref, Doc, N>["planLoad"];
  if (loader.commit === "own") {
    const session = loader.open(planRun);
    existing = (ids) => session.existing(ids);
    const plan = session.planLoad?.bind(session);
    if (plan !== undefined) planLoad = (_native, doc, ctx) => plan(doc, ctx);
  } else {
    const session = loader.open(planRun);
    existing = (ids) => session.existing(ids);
    const plan = session.planLoad?.bind(session);
    if (plan !== undefined) planLoad = (native, doc, ctx, sql) => plan(doc, ctx, { sql, native });
  }
  const pull = await planPull<Ref, Doc, N>({
    tx: a.tx,
    cursors: a.cursors,
    batchSize: a.batchSize,
    fetchConcurrency: a.fetchConcurrency,
    ...(a.lock === undefined ? {} : { lock: a.lock }),
    ...(a.maxRefs === undefined ? {} : { maxRefs: a.maxRefs }),
    source: {
      job: a.job,
      cursorOf: (ref) => (listMode === "sweep" ? undefined : a.connector.cursorOf(ref)),
      async list(cursor) {
        const got = await a.connector.list(listMode === "sweep" ? undefined : cursor, listMode);
        checkListingFacts(got, a.connector.capabilities);
        listing = got;
        return forMode(got, got.refs, listMode);
      },
      fetch: (ref) => a.connector.fetch(ref),
      existing,
      ...(planLoad === undefined ? {} : { planLoad }),
    },
  });
  const l = listing as ConnectorListing<Ref> | null;
  if (l === null) throw new Error("planConnector: the plan never listed");
  if (a.policy === undefined) return { pull, complete: l.complete };
  const decision = await decideListing({
    held: await (a.loader.held as NonNullable<LoaderBase["held"]>)(),
    listing: l,
    policy: { ...a.policy, confirm: false },
    nowMs: a.now(),
  });
  return { pull, complete: l.complete, decision };
}
