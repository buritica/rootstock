import { forEachBounded } from "../concurrency/index.ts";
import type { TxSql } from "../db/index.ts";
import { setCursor } from "../queue/index.ts";
import { type Breaker, quarantineSafe } from "../runs/index.ts";
import { withLoadContext } from "./context.ts";
import { input } from "./errors.ts";
import { type Resolved, resolveCandidates, resolvePending } from "./resolve.ts";
import { skipBeforeFetch, unchangedAfterFetch } from "./skip.ts";
import type {
  LoadContext,
  OwnLoadContext,
  OwnPullSource,
  PullArgs,
  PullCounts,
  PullDeps,
  PullDoc,
  PullFailure,
  PullRef,
  RunnerEvent,
} from "./types.ts";

/** Ends the pass with the failure the run settles with. */
class Stop extends Error {
  readonly failure: PullFailure;
  constructor(failure: PullFailure) {
    super(failure.kind);
    this.failure = failure;
  }
}

/** Anything but a `Stop` is a failure of the batch, as in a run that loads in one. */
const asStop = (error: unknown): Stop =>
  error instanceof Stop ? error : new Stop({ kind: "batch", error });

export interface OwnPullInput<R extends PullRef, D extends PullDoc, N> {
  readonly args: Pick<
    PullArgs<R, D, N>,
    "tx" | "quarantine" | "batchSize" | "fetchConcurrency" | "quota"
  >;
  readonly source: OwnPullSource<R, D, N>;
  /** Null: no cursor is written (a run without one, or a backfill). */
  readonly cursors: PullArgs<R, D, N>["cursors"];
  readonly runId: string;
  readonly refs: readonly R[];
  /** The run's live totals: a loaded or quarantined record is added once its bookkeeping committed. */
  readonly counts: PullCounts;
  readonly pending: ReadonlySet<string> | null;
  readonly breaker: Breaker | undefined;
  /** The run's guarded callbacks, the same ones the batch path uses. */
  readonly hooks: {
    readonly isQuota: (err: unknown) => boolean;
    readonly gate: () => Promise<void>;
    readonly meter: LoadContext["meter"];
    readonly count: LoadContext["count"];
    readonly describe: (err: unknown) => string;
    readonly mismatch: (asked: string, got: unknown) => string;
  };
  readonly emit: (e: RunnerEvent) => void;
  readonly deps: PullDeps;
}

/**
 * `quarantineSafe` in a batch's transaction, or a throw that rolls the batch
 * back: false means no row landed (`runs.record_failed` says why), and the
 * cursor must not pass a ref that has no row. Both commit paths use it. The
 * message carries the quarantine reason, since the row that held it is gone,
 * and caps the id: the usual trigger is an id over the payload cap.
 */
export async function quarantineOrStop(...a: Parameters<typeof quarantineSafe>): Promise<void> {
  if (!(await quarantineSafe(...a))) {
    const { externalId, reason } = a[2];
    throw new Error(
      `no quarantine row for ${capped(externalId, 120)}: run stopped there. ` +
        `Quarantined for: ${capped(reason, 200)}. runs.record_failed says why the row failed: ` +
        "an id over the quarantine's maxPayloadBytes never fits (raise it, or keep the ref out " +
        "of the listing); a transient database error clears on the next run",
    );
  }
}

/** `JSON.stringify(s)`, cut to `max` characters with its full length named. */
function capped(s: string, max: number): string {
  return s.length <= max
    ? JSON.stringify(s)
    : `${JSON.stringify(s.slice(0, max))}… (${s.length} characters)`;
}

/**
 * The `commit` refusals of runPull and planPull, before any I/O: a value
 * other than "batch" or "own", and `tryRepoint` beside `commit: "own"` in a
 * run (the source's load owns its transaction, so there is no savepoint to
 * repoint in).
 */
export function checkCommit(
  fn: string,
  s: { readonly commit?: string; readonly tryRepoint?: object },
  needsLoad: boolean,
): void {
  if (s.commit !== undefined && s.commit !== "batch" && s.commit !== "own") {
    throw input(fn, "source.commit", 'must be "batch" or "own" when given', s.commit);
  }
  if (needsLoad && s.commit === "own" && s.tryRepoint !== undefined) {
    throw input(fn, "source.tryRepoint", 'is not available with commit "own"', s.tryRepoint);
  }
}

type Bucket = "written" | "unchanged" | "quarantined";

/**
 * The batches of a run whose source loads in its own transactions
 * (`OwnPullSource`). Records go through a pool of `fetchConcurrency` workers,
 * each fetching and then loading one record, so only that many docs are in
 * memory. After a record's load, one short transaction of the runner's writes
 * its quarantine or resolve row and the cursor, gated as its last statement.
 *
 * - The cursor covers the longest finished prefix of the listing: a record
 *   that finished ahead of an earlier one never moves it past that one.
 * - Bookkeeping transactions run one at a time, so a cursor never goes back.
 * - A refused gate, the runner's or one the load called, ends the run
 *   `lost-lock` and quarantines nothing.
 * - A bookkeeping transaction that fails ends the run (`batch`). The record's
 *   load has committed by then: the next run finds it unchanged. A quarantine
 *   row that can't be written fails it too, so the cursor never passes a
 *   record with no row.
 */
export async function pullOwn<R extends PullRef, D extends PullDoc, N>(
  o: OwnPullInput<R, D, N>,
): Promise<PullFailure | undefined> {
  const { args, source, cursors, runId, refs, counts, breaker, emit, deps } = o;
  const { job } = source;

  /** The first gate that refused; from then on the runner writes nothing. */
  let lost: { error: unknown } | undefined;
  const gate = async (): Promise<void> => {
    try {
      await o.hooks.gate();
    } catch (error) {
      lost ??= { error };
      throw error;
    }
  };
  const stopLost = (): Stop => new Stop({ kind: "lost-lock", error: lost?.error });
  const gateOrStop = async (): Promise<void> => {
    try {
      await gate();
    } catch {
      throw stopLost();
    }
  };

  /** Ids written or found unchanged: a repeat of one is a duplicate. */
  const processed = new Set<string>();
  const quarantinedThisRun = new Set<string>();

  // The cursor: `next` is the value of the last ref of the finished prefix.
  const finished = new Set<number>();
  let prefix = 0;
  let next: unknown;
  const finish = (at: number): void => {
    finished.add(at);
    while (finished.delete(prefix)) {
      if (cursors !== null) {
        const c = source.cursorOf(refs[prefix] as R);
        if (c !== undefined) next = c;
      }
      prefix += 1;
    }
  };

  let resolvedHere: { written: string[]; unchanged: string[] } = { written: [], unchanged: [] };
  let tail: Promise<void> = Promise.resolve();
  /** Set once bookkeeping failed: a later cursor would cover the record it lost. */
  let broken: Stop | undefined;
  /**
   * One bookkeeping transaction, after those before it. `at`: the positions
   * it finishes, marked in here so that no earlier transaction's cursor
   * covers a record whose own row is not written yet.
   */
  const book = (a: {
    readonly at?: readonly number[];
    readonly put?: { readonly id: string; readonly payload: unknown; readonly reason: string };
    readonly written?: readonly string[];
    readonly unchanged?: readonly string[];
  }): Promise<void> => {
    const run = async (): Promise<void> => {
      if (lost !== undefined) throw stopLost();
      if (broken !== undefined) throw broken;
      for (const at of a.at ?? []) finish(at);
      const c = resolveCandidates({
        written: a.written ?? [],
        unchanged: a.unchanged ?? [],
        quarantinedHere: new Set(),
        quarantinedThisRun,
        pending: o.pending,
      });
      const cursor = next;
      if (a.put === undefined && c.candidates.length === 0 && cursor === undefined) return;
      let resolved: Resolved = { written: [], unchanged: [] };
      await args.tx.begin(async (t: TxSql<N>) => {
        if (a.put !== undefined) {
          const { id: externalId, payload, reason } = a.put;
          const row = { job, externalId, payload, reason, runId };
          await quarantineOrStop(t, args.quarantine, row, deps.runs);
        }
        if (c.candidates.length > 0) {
          try {
            resolved = await t.savepoint((sp) =>
              resolvePending(sp, args.quarantine, job, deps.runs, c),
            );
          } catch (error) {
            emit({
              type: "runner.resolve_failed",
              job,
              runId,
              count: c.candidates.length,
              error,
            });
          }
        }
        if (cursor !== undefined && cursors !== null) {
          await setCursor(t, cursors, job, cursor, deps.queueHooks);
        }
        await gate();
      });
      if (next === cursor) next = undefined;
      counts.resolved += resolved.written.length + resolved.unchanged.length;
      resolvedHere.written.push(...resolved.written);
      resolvedHere.unchanged.push(...resolved.unchanged);
    };
    const mine = tail.then(run).catch((error: unknown) => {
      broken ??= lost !== undefined ? stopLost() : asStop(error);
      throw broken;
    });
    tail = mine.catch(() => undefined);
    return mine;
  };

  let batch = 0;
  for (let from = 0; from < refs.length; from += args.batchSize) {
    batch += 1;
    const window = refs.slice(from, from + args.batchSize);
    const b = { written: 0, unchanged: 0, quarantined: 0 };
    const resolvedBefore = counts.resolved;
    resolvedHere = { written: [], unchanged: [] };
    const tally = (bucket: Bucket): void => {
      counts[bucket] += 1;
      b[bucket] += 1;
    };
    const report = (): void => {
      const size = b.written + b.unchanged + b.quarantined;
      if (size === 0) return;
      const resolved = counts.resolved - resolvedBefore;
      emit({ type: "runner.batch_committed", job, runId, batch, size, ...b, resolved });
      if (resolved > 0) emit({ type: "runner.resolved", job, runId, batch, ...resolvedHere });
    };

    try {
      await gateOrStop();
      let known: ReadonlyMap<string, string | null>;
      try {
        known = await source.existing(window.map((r) => r.externalId));
      } catch (error) {
        throw new Stop({ kind: "batch", error });
      }

      const quarantine = async (at: number, payload: unknown, reason: string): Promise<void> => {
        const id = (refs[at] as R).externalId;
        await book({ at: [at], put: { id, payload, reason } });
        quarantinedThisRun.add(id);
        tally("quarantined");
      };
      const settle = async (at: number, bucket: "written" | "unchanged"): Promise<void> => {
        const id = (refs[at] as R).externalId;
        await book({ at: [at], [bucket]: [id] });
        processed.add(id);
        tally(bucket);
      };

      /** One record: fetch, load, bookkeeping. */
      const record = async (at: number): Promise<void> => {
        const ref = refs[at] as R;
        const id = ref.externalId;
        let doc: D;
        try {
          doc = await source.fetch(ref);
        } catch (error) {
          return quarantine(at, ref, o.hooks.describe(error));
        }
        if (doc?.externalId !== id) {
          return quarantine(at, ref, o.hooks.mismatch(id, doc?.externalId));
        }
        // The fetch may have taken minutes.
        await gateOrStop();
        counts.fetched += 1;
        if (unchangedAfterFetch(ref, doc, known)) return settle(at, "unchanged");

        let quotaHit = false;
        const ctx: OwnLoadContext = {
          quotaHit: () => {
            quotaHit = true;
          },
          meter: o.hooks.meter,
          count: o.hooks.count,
          ensureExclusive: gate,
        };
        let failed: { error: unknown } | undefined;
        try {
          await withLoadContext(ctx, () => source.load(doc, ctx));
        } catch (error) {
          failed = { error };
        }
        // Before anything else: a load may wrap or swallow the refusal.
        if (lost !== undefined) throw stopLost();
        if (failed === undefined) await settle(at, "written");
        else await quarantine(at, doc, o.hooks.describe(failed.error));

        if (breaker === undefined) return;
        if (quotaHit || (failed !== undefined && o.hooks.isQuota(failed.error))) {
          breaker.hit();
          if (breaker.tripped) {
            throw new Stop({ kind: "quota", count: breaker.count, externalId: id });
          }
        } else if (failed === undefined) breaker.clear();
      };

      // Skips and repeats settle here, without a gate or a worker; a repeat
      // of a record still in flight waits for it.
      const skipped: string[] = [];
      const skippedAt: number[] = [];
      const inFlight = new Map<string, Promise<void>>();
      const work: number[] = [];
      const queued = new Set<string>();
      for (const [i, ref] of window.entries()) {
        const id = ref.externalId;
        const at = from + i;
        if (queued.has(id)) work.push(at);
        else if (processed.has(id)) {
          skippedAt.push(at);
          tally("quarantined");
        } else if (skipBeforeFetch(ref, known)) {
          skippedAt.push(at);
          processed.add(id);
          skipped.push(id);
          tally("unchanged");
        } else {
          queued.add(id);
          work.push(at);
        }
      }
      if (skippedAt.length > 0) await book({ at: skippedAt, unchanged: skipped });

      await forEachBounded(
        work,
        { width: args.fetchConcurrency, before: gateOrStop },
        async (at) => {
          const id = (refs[at] as R).externalId;
          const earlier = inFlight.get(id);
          const mine = (async () => {
            await earlier?.catch(() => undefined);
            if (processed.has(id)) {
              await book({ at: [at] });
              tally("quarantined");
              return;
            }
            await record(at);
          })();
          inFlight.set(id, mine);
          await mine;
        },
      );
      // The cursor of a prefix whose last records needed no bookkeeping.
      await book({});
    } catch (error) {
      report();
      return asStop(error).failure;
    }
    report();
  }
  return undefined;
}
