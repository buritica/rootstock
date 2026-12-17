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
  written: string[];
  /** Found matching what is stored (skipped, repointed, or equal after the fetch). */
  unchanged: string[];
}

/**
 * The job's pending quarantine ids, read once before a run's first batch.
 * The lock holder is the only writer of the job's rows, so the set stays
 * true for the run once each batch's own quarantines are added. Null when
 * the read fails: the run then asks the database per batch instead.
 */
export async function readPending(
  sql: Sql,
  table: QuarantineTable,
  job: string,
): Promise<Set<string> | null> {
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
  const out: Resolved = { written: [], unchanged: [] };
  const ids = (await pendingQuarantine(sql, table, { job, externalIds: c.candidates })).map(
    (p) => p.externalId,
  );
  if (ids.length === 0) return out;
  await resolveQuarantine(sql, table, { job, externalIds: ids }, runs);
  for (const id of ids) (c.writtenIds.has(id) ? out.written : out.unchanged).push(id);
  return out;
}
