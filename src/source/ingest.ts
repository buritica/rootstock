/**
 * `ingestRefs`: given refs (a webhook's page ids) or given docs (a push
 * batch) into a loader, under the pull runner, with no listing, no cursor
 * and no listing safety. It writes a run row like any pull, quarantines what
 * fails, resolves what it writes, and answers one verdict per input id in
 * input order, so a webhook worker or a push door can tell its caller what
 * happened to each record.
 */
import type { Transactor } from "../db/index.ts";
import { safeHook } from "../internal/slice.ts";
import type { RunLock } from "../lock/index.ts";
import {
  type PullArgs,
  type PullDeps,
  type PullDoc,
  type PullFailure,
  type PullRef,
  type PullReport,
  type PullSource,
  RootstockRunnerError,
  runPull,
} from "../runner/index.ts";
import type { QuarantineTable, RunsSlice } from "../runs/index.ts";
import {
  type Connector,
  type ConnectorListing,
  FAILURE_KINDS,
  type FailureKind,
  type Loader,
  type LoaderRun,
  type LoaderSession,
} from "./connector.ts";

/** What happened to one input record. `skipped` and every failure carry a reason. */
export type VerdictStatus = "indexed" | "unchanged" | "skipped" | "retry" | "error";

export interface Verdict {
  readonly id: string;
  readonly status: VerdictStatus;
  /** Short and fixed-form: never an error's own text, which can carry database or source detail. */
  readonly reason?: string;
}

/** The connector half `ingestRefs` reads: it lists nothing, so only `fetch` and its classifier. */
export type IngestConnector<Ref extends PullRef, Doc extends PullDoc> = Pick<
  Connector<Ref, Doc>,
  "surface" | "hashRule" | "fetch" | "classify"
>;

interface IngestCommon<Doc extends PullDoc, N> {
  /** The runs job and quarantine job: carry the surface (`push:<surface>`, `webhook:pages`). */
  readonly job: string;
  /** A mode the job declares. */
  readonly mode: string;
  readonly loader: Loader<Doc, N>;
  readonly tx: Transactor<N>;
  readonly runs: RunsSlice;
  readonly quarantine: QuarantineTable;
  readonly lock: RunLock;
  readonly batchSize: number;
  /** Default 1. */
  readonly fetchConcurrency?: number;
  /**
   * A load throw's verdict (the doc is quarantined either way). Default
   * `error`, reason "load failed". Return `retry` for a cause a later attempt
   * outlives, such as write contention. A throw here falls back to the default.
   */
  readonly loadVerdict?: (err: unknown) => {
    readonly status: "retry" | "error";
    readonly reason: string;
  };
  readonly quota?: PullArgs<PullRef, Doc, N>["quota"];
  readonly describe?: PullArgs<PullRef, Doc, N>["describe"];
  readonly reasonOf?: PullArgs<PullRef, Doc, N>["reasonOf"];
  readonly afterRun?: PullArgs<PullRef, Doc, N>["afterRun"];
}

/** Refs, fetched through the connector (the webhook path). */
export interface IngestRefsByRef<Ref extends PullRef, Doc extends PullDoc, N>
  extends IngestCommon<Doc, N> {
  readonly refs: readonly Ref[];
  readonly docs?: never;
  readonly connector: IngestConnector<Ref, Doc>;
  /**
   * Before any fetch, per ref, in input order: a reason leaves the ref out
   * (verdict `skipped`, counted as excluded on the run row under that
   * reason). The place for a check that is not a failure, such as a page
   * the app does not crawl. A throw fails the run before anything is
   * fetched (every verdict `retry`).
   */
  readonly screen?: (ref: Ref) => string | null | Promise<string | null>;
  /** After a fetch threw: the app's log line. A throw here is ignored. */
  readonly onFetchError?: (ref: Ref, err: unknown, kind: FailureKind) => void;
}

/** Docs already in hand (the push batch): nothing is fetched. */
export interface IngestRefsByDoc<Doc extends PullDoc, N> extends IngestCommon<Doc, N> {
  readonly docs: readonly Doc[];
  readonly refs?: never;
  readonly connector?: never;
  readonly screen?: (doc: Doc) => string | null | Promise<string | null>;
}

export type IngestRefsArgs<Ref extends PullRef, Doc extends PullDoc, N> =
  IngestRefsByRef<Ref, Doc, N> | IngestRefsByDoc<Doc, N>;

export interface IngestReport extends PullReport {
  /** One per input record, in input order. */
  readonly verdicts: readonly Verdict[];
}

const bad = (field: string, what: string, value: unknown) =>
  new RootstockRunnerError(
    "ERR_ROOTSTOCK_RUNNER_INPUT",
    `ingestRefs(): ${field} ${what} — got ${String(value)}`,
  );

/** A fetch failure a later attempt can outlive answers `retry`; the record's own fault answers `error`. */
const RETRY_KINDS: ReadonlySet<FailureKind> = new Set(["transient", "throttled", "exhausted"]);

const runFailedReason = (f: PullFailure | undefined): string =>
  `run failed before this record settled (${f?.kind ?? "unknown"})`;

/**
 * Ingests given refs or docs into a loader as one run (`docs/connectors.md`).
 * Each record is fetched (refs only), skipped when the loader already holds
 * its hash, loaded in its own savepoint of the batch transaction, or
 * quarantined; nothing is listed, no cursor is read or written, and nothing
 * is archived. A ref that carries `contentHash` equal to the stored hash is
 * skipped before its fetch.
 *
 * Verdicts: `indexed` (written by a committed batch), `unchanged` (the
 * stored hash matched, or a rename claim took it), `skipped` (`screen`'s
 * reason, or a duplicate id), `retry` (a transient fetch failure, a batch
 * that rolled back, a run that stopped first, or `loadVerdict` said so),
 * `error` (a fetch failure that is the record's own, or a load throw).
 */
export async function ingestRefs<Ref extends PullRef, Doc extends PullDoc, N>(
  a: IngestRefsArgs<Ref, Doc, N>,
  deps: PullDeps,
): Promise<IngestReport> {
  const { loader } = a;
  const byDoc = a.docs !== undefined;
  if (byDoc === (a.refs !== undefined))
    throw bad("refs | docs", "exactly one is required", "both or neither");
  const input: readonly (Ref | Doc)[] = byDoc
    ? (a.docs as readonly Doc[])
    : (a.refs as readonly Ref[]);
  if (!Array.isArray(input)) throw bad(byDoc ? "docs" : "refs", "must be an array", input);
  if (!byDoc) {
    const c = a.connector as IngestConnector<Ref, Doc> | undefined;
    if (typeof c?.fetch !== "function")
      throw bad("connector", "with fetch is required with refs", c);
    if (c.surface !== loader?.surface)
      throw bad("loader.surface", `must match the connector's (${c.surface})`, loader?.surface);
    if (loader.hashRule !== undefined && loader.hashRule?.name !== c.hashRule?.name) {
      throw bad(
        "loader.hashRule",
        `must name the connector's rule (${c.hashRule?.name})`,
        loader.hashRule?.name,
      );
    }
  }
  if (loader?.commit !== "batch")
    throw bad("loader.commit", 'must be "batch" (own-commit is not built yet)', loader?.commit);
  if (loader.maxBatch !== undefined && a.batchSize > loader.maxBatch) {
    throw bad(
      "batchSize",
      `must be at most the loader's maxBatch (${loader.maxBatch})`,
      a.batchSize,
    );
  }

  const verdicts = new Map<string, Verdict>();
  const order: string[] = [];
  /** Distinct inputs, first occurrence of an id; a repeat answers `skipped`. */
  const distinct: (Ref | Doc)[] = [];
  const dupes = new Set<number>();
  const seen = new Set<string>();
  input.forEach((r, at) => {
    const id = (r as PullRef | undefined)?.externalId;
    if (typeof id !== "string" || id === "")
      throw bad(`${byDoc ? "docs" : "refs"}[${at}].externalId`, "must be a non-empty string", id);
    order.push(id);
    if (seen.has(id)) dupes.add(at);
    else {
      seen.add(id);
      distinct.push(r);
    }
  });

  const docOf = new Map<string, Doc>();
  if (byDoc) for (const d of distinct as Doc[]) docOf.set(d.externalId, d);
  const classify = (err: unknown): FailureKind => {
    const c = byDoc ? undefined : (a.connector as IngestConnector<Ref, Doc>).classify;
    if (c === undefined) return "transient";
    try {
      const k = c(err);
      return FAILURE_KINDS.includes(k) ? k : "transient";
    } catch {
      return "transient";
    }
  };
  const loadVerdict = (err: unknown): { status: "retry" | "error"; reason: string } => {
    const fallback = { status: "error" as const, reason: "load failed" };
    if (a.loadVerdict === undefined) return fallback;
    try {
      const v = a.loadVerdict(err);
      return (v?.status === "retry" || v?.status === "error") &&
        typeof v.reason === "string" &&
        v.reason !== ""
        ? { status: v.status, reason: v.reason }
        : fallback;
    } catch {
      return fallback;
    }
  };

  let listing: ConnectorListing<PullRef> | null = null;
  let runId = "";
  const run: LoaderRun = {
    job: a.job,
    mode: a.mode,
    listMode: "incremental",
    get runId() {
      return runId;
    },
    get listing() {
      return listing;
    },
  };
  const session: LoaderSession<Doc, N> = loader.open(run);
  /** Ids whose fetch began since the last batch settled (their quarantine and writes share its transaction). */
  let touched: string[] = [];
  /** What each touched id came to inside its batch; final once the batch commits. */
  const pending = new Map<string, Verdict>();
  const settling: Promise<unknown>[] = [];
  let inFlight: string[] = [];

  const settleBatch = (committed: boolean): void => {
    for (const id of touched) {
      const v = pending.get(id);
      // A rolled-back batch wrote nothing for any of its records, failures included.
      if (!committed) verdicts.set(id, { id, status: "retry", reason: "batch rolled back" });
      else if (v !== undefined) verdicts.set(id, v);
      // Fetched, then neither loaded nor failed: the stored hash matched.
      else verdicts.set(id, { id, status: "unchanged" });
      pending.delete(id);
    }
    touched = [];
    const ids = [...new Set(inFlight)];
    inFlight = [];
    if (session.settled === undefined) return;
    try {
      settling.push(Promise.resolve(session.settled({ committed, ids })).catch(() => undefined));
    } catch {
      // Ignored: the batch already committed or rolled back.
    }
  };

  const source: PullSource<PullRef, Doc, N> = {
    job: a.job,
    cursorOf: () => undefined,
    async list() {
      const refs: PullRef[] = [];
      const reasons = new Map<string, number>();
      for (const r of distinct) {
        const reason =
          a.screen === undefined
            ? null
            : await (a.screen as (x: Ref | Doc) => string | null | Promise<string | null>)(r);
        const id = r.externalId;
        if (typeof reason === "string" && reason !== "") {
          verdicts.set(id, { id, status: "skipped", reason });
          reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
          continue;
        }
        refs.push(byDoc ? { externalId: id, contentHash: (r as Doc).contentHash } : (r as Ref));
      }
      if (dupes.size > 0) reasons.set("duplicate id", dupes.size);
      const excluded = [...reasons].map(([reason, count]) => ({ reason, count }));
      listing = {
        refs,
        complete: { complete: false, reason: "given refs, not a listing" },
        excluded,
      };
      return { refs, excluded };
    },
    fetch: async (ref) => {
      const id = ref.externalId;
      touched.push(id);
      if (byDoc) return docOf.get(id) as Doc;
      try {
        return await (a.connector as IngestConnector<Ref, Doc>).fetch(ref as Ref);
      } catch (err) {
        const kind = classify(err);
        pending.set(id, {
          id,
          status: RETRY_KINDS.has(kind) ? "retry" : "error",
          reason: `source read failed (${kind})`,
        });
        try {
          (a as IngestRefsByRef<Ref, Doc, N>).onFetchError?.(ref as Ref, err, kind);
        } catch {
          // The app's log line never changes the run.
        }
        throw err;
      }
    },
    existing: (ids) => session.existing(ids),
    async load(native, doc, ctx, sql) {
      try {
        await session.load(doc, ctx, { sql, native });
      } catch (err) {
        const v = loadVerdict(err);
        pending.set(doc.externalId, { id: doc.externalId, ...v });
        throw err;
      }
      pending.set(doc.externalId, { id: doc.externalId, status: "indexed" });
      inFlight.push(doc.externalId);
    },
    ...(session.tryRepoint === undefined
      ? {}
      : {
          async tryRepoint(native: N, doc: Doc, ctx, sql) {
            const claimed = await (session.tryRepoint as NonNullable<typeof session.tryRepoint>)(
              doc,
              ctx,
              {
                sql,
                native,
              },
            );
            if (claimed === true) {
              pending.set(doc.externalId, { id: doc.externalId, status: "unchanged" });
              inFlight.push(doc.externalId);
            }
            return claimed;
          },
        }),
  } as PullSource<PullRef, Doc, N>;

  const report = await runPull<PullRef, Doc, N>(
    {
      tx: a.tx,
      runs: a.runs,
      quarantine: a.quarantine,
      cursors: null,
      source,
      mode: a.mode,
      lock: a.lock,
      batchSize: a.batchSize,
      fetchConcurrency: a.fetchConcurrency ?? 1,
      ...(a.quota === undefined ? {} : { quota: a.quota }),
      ...(a.describe === undefined ? {} : { describe: a.describe }),
      ...(a.reasonOf === undefined ? {} : { reasonOf: a.reasonOf }),
      ...(a.afterRun === undefined ? {} : { afterRun: a.afterRun }),
    },
    {
      ...deps,
      onEvent: (e) => {
        if (e.type === "runner.pull_started") runId = e.runId;
        safeHook(deps.onEvent, e);
        if (e.type === "runner.batch_committed") settleBatch(true);
        if (e.type === "runner.batch_rolled_back") settleBatch(false);
      },
    },
  );
  await Promise.all(settling);
  // A batch the run never settled (it stopped mid-batch) wrote nothing.
  for (const id of touched)
    verdicts.set(id, { id, status: "retry", reason: runFailedReason(report.failure) });

  const out: Verdict[] = order.map((id, at) => {
    if (dupes.has(at)) return { id, status: "skipped", reason: "duplicate id" };
    const v = verdicts.get(id);
    if (v !== undefined) return v;
    // Never fetched: skipped before its fetch on a matching hash, unless the run stopped first.
    return report.status === "ok"
      ? { id, status: "unchanged" }
      : { id, status: "retry", reason: runFailedReason(report.failure) };
  });
  return { ...report, verdicts: out };
}
