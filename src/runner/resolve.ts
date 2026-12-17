import type { Sql } from "../db/index.ts";
import {
  pendingQuarantine,
  type QuarantineTable,
  type RunsDeps,
  resolveQuarantine,
} from "../runs/index.ts";

/** Pending quarantine rows a batch resolved, by cause. */
export interface Resolved {
  /** Loaded by the batch. */
  readonly written: readonly string[];
  /** Found matching what is stored (skipped, repointed, or equal after the fetch). */
  readonly unchanged: readonly string[];
}

/**
 * The job's pending quarantine ids, read once before a run's first batch.
 * Precondition: while the run holds its lock, only the run writes the job's
 * quarantine rows. Inside rootstock that holds (runPull's put is the only
 * writer), but `quarantine`/`quarantineSafe` take no lock. A row another
 * writer adds after this read is not resolved by this run, even when a batch
 * writes its id or finds it unchanged; it resolves on a later run that lists
 * the id again (with a cursor source, only once the id changes). The same race
 * exists without this read, after a batch's step 3: the read widens it from
 * the batch to the run. Each batch's own quarantines are added separately
 * (`quarantinedThisRun`). Reads every pending row of the job, reason text
 * included. Null when the read fails: the run then asks per batch instead.
 */
export async function readPending(
  sql: Sql,
  table: QuarantineTable,
  job: string,
): Promise<Set<string> | null> {
  // ponytail: reads every pending row; ids-only capped read (new QU statement) when a job's pending rows pass 1k
  try {
    return new Set((await pendingQuarantine(sql, table, { job })).map((p) => p.externalId));
  } catch {
    return null;
  }
}

/**
 * The ids whose pending rows a batch may resolve (P7.5 step 3): written here,
 * or found unchanged (the stored hash matches, so a row left by an earlier
 * run's failure is moot: another writer, such as a push, stored it since).
 * Never an id quarantined in this batch, nor an unchanged id quarantined
 * earlier in the run; and only ids that can have a pending row: in
 * `pending` (null: unknown, so any), or quarantined earlier in the run.
 */
export function resolveCandidates(a: {
  written: readonly string[];
  unchanged: readonly string[];
  quarantinedHere: ReadonlySet<string>;
  quarantinedThisRun: ReadonlySet<string>;
  pending: ReadonlySet<string> | null;
}): { writtenIds: ReadonlySet<string>; candidates: string[] } {
  const may = (id: string): boolean =>
    !a.quarantinedHere.has(id) &&
    (a.pending === null || a.pending.has(id) || a.quarantinedThisRun.has(id));
  const writtenIds = new Set(a.written.filter(may));
  const unchanged = a.unchanged.filter((id) => may(id) && !a.quarantinedThisRun.has(id));
  return { writtenIds, candidates: [...writtenIds, ...unchanged] };
}

/** Resolves the candidates' pending rows on `sql` (a savepoint); throws on a database error. */
export async function resolvePending(
  sql: Sql,
  table: QuarantineTable,
  job: string,
  runs: Pick<RunsDeps, "onEvent">,
  c: { writtenIds: ReadonlySet<string>; candidates: readonly string[] },
): Promise<Resolved> {
  // ponytail: two round trips (QU3 then QU2); one RETURNING statement if resolve latency shows in batch timings
  const ids = (await pendingQuarantine(sql, table, { job, externalIds: c.candidates })).map(
    (p) => p.externalId,
  );
  if (ids.length === 0) return { written: [], unchanged: [] };
  await resolveQuarantine(sql, table, { job, externalIds: ids }, runs);
  return {
    written: ids.filter((id) => c.writtenIds.has(id)),
    unchanged: ids.filter((id) => !c.writtenIds.has(id)),
  };
}
