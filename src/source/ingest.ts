/**
 * `ingestRefs`: given refs (a webhook's page ids) or given docs (a push
 * batch) into a loader, under the pull runner, with no listing, no cursor
 * and no listing safety. It writes a run row like any pull, quarantines what
 * fails, resolves what it writes, and answers one verdict per input id in
 * input order, so a webhook worker or a push door can tell its caller what
 * happened to each record.
 */
import { pgCode, type Transactor } from "../db/index.ts";
import { WriteContentionError } from "../graph/write.ts";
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
  runPull,
} from "../runner/index.ts";
import type { QuarantineTable, RunsSlice } from "../runs/index.ts";
import type {
  Connector,
  ConnectorListing,
  FailureKind,
  Loader,
  LoaderRun,
  LoaderSession,
} from "./connector.ts";
import { checkLoaderFits, classifyOf, bad as inputError } from "./host.ts";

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
  /**
   * The runs job and quarantine job: the pull's own (its quarantine rows then
   * resolve on either path) or one of its own (`<job>:webhook`).
   */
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
   * A load throw's verdict (the doc is quarantined either way). Default:
   * `retry` for write contention (`WriteContentionError`) or a SQLSTATE a
   * later attempt outlives (serialization, deadlock, lock or resource waits,
   * a timeout; the set `receivePush` retries), else `error`, reason "load
   * failed". A throw here, or a malformed answer, falls back to the default.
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
   * reason; a NUL in it becomes U+FFFD, which the run row cannot hold).
   * The place for a check that is not a failure, such as a page the app does
   * not crawl. A throw fails the run before anything is fetched: refs it
   * already screened out keep `skipped`, duplicates and invalid ids keep
   * theirs, and every other verdict is `retry`.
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
  inputError(field, what, value, "ingestRefs");

/** A fetch failure a later attempt can outlive answers `retry`; the record's own fault answers `error`. */
const RETRY_KINDS: ReadonlySet<FailureKind> = new Set(["transient", "throttled", "exhausted"]);

const runFailedReason = (f: PullFailure | undefined): string =>
  `run failed before this record settled (${f?.kind ?? "unknown"})`;

/**
 * The SQLSTATEs `receivePush`'s `verdictOf` (`index.ts`) retries; keep the two
 * sets equal.
 */
const RETRY_SQLSTATES: ReadonlySet<string> = new Set([
  "40001",
  "40P01",
  "55P03",
  "55006",
  "53100",
  "53200",
  "53300",
  "57014",
  "58030",
]);

/** `loadVerdict`'s default: `verdictOf`'s retry classification, else the record's own `error`. */
function defaultLoadVerdict(err: unknown): { status: "retry" | "error"; reason: string } {
  if (err instanceof WriteContentionError) return { status: "retry", reason: "write contention" };
  const code = pgCode(err);
  if (code !== undefined && RETRY_SQLSTATES.has(code))
    return { status: "retry", reason: `database error (SQLSTATE ${code})` };
  return { status: "error", reason: "load failed" };
}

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
 * reason, or a duplicate id: refs keep the first occurrence, docs the last,
 * the newest in a push), `retry` (a transient fetch failure, a batch that
 * rolled back, a run that stopped first, a quota stop included, or
 * `loadVerdict` said so), `error` (a fetch failure that is the record's own,
 * a fetched doc for another id or none, an id containing NUL, which is left
 * out of the run, or a load throw `loadVerdict` did not call `retry`).
 *
 * Throws before any I/O on bad input. Can also throw after the run row
 * exists, with no verdicts: `ERR_ROOTSTOCK_RUNNER_START`, or an error
 * `runPull` rethrows after settling its row `threw` (such as a failed read
 * of the job's pending quarantine rows). Treat every input as `retry` then.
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
    checkLoaderFits("ingestRefs", c, loader, undefined);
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
  /** Positions of a repeated id that answer `skipped`: refs keep the first, docs the last (the newest). */
  const dupes = new Set<number>();
  /** Each distinct id's kept position. */
  const keptAt = new Map<string, number>();
  input.forEach((r, at) => {
    const id = (r as PullRef | undefined)?.externalId;
    if (typeof id !== "string" || id === "")
      throw bad(`${byDoc ? "docs" : "refs"}[${at}].externalId`, "must be a non-empty string", id);
    order.push(id);
    // runPull's checkListing refuses a NUL id (it could never be quarantined): this record only.
    if (id.includes("\u0000")) {
      verdicts.set(id, { id, status: "error", reason: "invalid id" });
      return;
    }
    const prior = keptAt.get(id);
    if (prior !== undefined && !byDoc) {
      dupes.add(at);
      return;
    }
    if (prior !== undefined) dupes.add(prior);
    keptAt.set(id, at);
  });
  /** Distinct inputs, in input order of their kept position. */
  const distinct: (Ref | Doc)[] = [...keptAt.values()]
    .sort((x, y) => x - y)
    .map((at) => input[at] as Ref | Doc);

  const docOf = new Map<string, Doc>();
  if (byDoc) for (const d of distinct as Doc[]) docOf.set(d.externalId, d);
  const loadVerdict = (err: unknown): { status: "retry" | "error"; reason: string } => {
    const fallback = defaultLoadVerdict(err);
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
  /** The ids the run lists, in order: runPull's batch `n` is `listed.slice((n - 1) * batchSize)`, `batchSize` long. */
  let listed: string[] = [];
  /** What an id came to in its batch (a fetch failure, a doc for another id, a load, a claim); final once the batch commits. */
  const pending = new Map<string, Verdict>();
  const settling: Promise<void>[] = [];
  let inFlight: string[] = [];

  /**
   * Settles the ids of batch `n` the runner reports: committed, the first
   * `size` of them (a quota trip commits through the tripping ref and stops;
   * the rest settled nothing and keep no verdict, so they answer `retry`);
   * rolled back, all of them.
   */
  const settleBatch = (n: number, size: number | null): void => {
    const start = (n - 1) * a.batchSize;
    for (const id of listed.slice(start, start + (size ?? a.batchSize))) {
      const v = pending.get(id);
      // A rolled-back batch wrote nothing for any of its records, failures included.
      if (size === null) verdicts.set(id, { id, status: "retry", reason: "batch rolled back" });
      else if (v !== undefined) verdicts.set(id, v);
      // Settled by a committed batch with nothing pending: every other runner
      // step sets `pending`, so the stored hash matched (before or after the fetch).
      else verdicts.set(id, { id, status: "unchanged" });
    }
    const ids = [...new Set(inFlight)];
    inFlight = [];
    if (session.settled === undefined) return;
    try {
      settling.push(
        Promise.resolve(session.settled({ committed: size !== null, ids })).catch(() => undefined),
      );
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
          // foldExclusions refuses a NUL, which would fail the whole run.
          const said = reason.replaceAll("\u0000", "\uFFFD");
          verdicts.set(id, { id, status: "skipped", reason: said });
          reasons.set(said, (reasons.get(said) ?? 0) + 1);
          continue;
        }
        refs.push(byDoc ? { externalId: id, contentHash: (r as Doc).contentHash } : (r as Ref));
      }
      if (dupes.size > 0)
        reasons.set("duplicate id", (reasons.get("duplicate id") ?? 0) + dupes.size);
      listed = refs.map((r) => r.externalId);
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
      if (byDoc) return docOf.get(id) as Doc;
      const connector = a.connector as IngestConnector<Ref, Doc>;
      let doc: Doc;
      try {
        doc = await connector.fetch(ref as Ref);
      } catch (err) {
        const kind = classifyOf(connector)(err);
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
      // runPull's step (d) quarantines a doc for another id, or none, without loading it.
      if ((doc as PullDoc | null | undefined)?.externalId !== id)
        pending.set(id, { id, status: "error", reason: "source returned a different record" });
      return doc;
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
  };
  const repoint = session.tryRepoint?.bind(session);
  if (repoint !== undefined) {
    source.tryRepoint = async (native, doc, ctx, sql) => {
      const claimed = await repoint(doc, ctx, { sql, native });
      if (claimed === true) {
        pending.set(doc.externalId, { id: doc.externalId, status: "unchanged" });
        inFlight.push(doc.externalId);
      }
      return claimed;
    };
  }

  let report: PullReport;
  try {
    report = await runPull<PullRef, Doc, N>(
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
          if (e.type === "runner.batch_committed") settleBatch(e.batch, e.size);
          if (e.type === "runner.batch_rolled_back") settleBatch(e.batch, null);
        },
      },
    );
  } finally {
    await Promise.all(settling);
  }

  const out: Verdict[] = order.map((id, at) => {
    if (dupes.has(at)) return { id, status: "skipped", reason: "duplicate id" };
    // No verdict: no committed batch settled it (the run stopped first, a quota stop included).
    return verdicts.get(id) ?? { id, status: "retry", reason: runFailedReason(report.failure) };
  });
  return { ...report, verdicts: out };
}
