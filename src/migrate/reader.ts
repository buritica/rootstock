import type { Transactor } from "../db/index.ts";
import { q } from "../internal/slice.ts";
import { fail } from "./errors.ts";
import { assertMigrateSlice, type MigrateSlice } from "./slice.ts";
import { isMigrationReady, type MigrationStatus, migrationStatus } from "./status.ts";
import type { TrackedSource } from "./tracked.ts";

export interface MigrationsReaderOptions {
  /**
   * Unset (the default): each read is `migrationStatus` over the transactor's
   * root `sql`, autocommit, with no bound of its own (give the client a
   * statement_timeout). An integer > 0: each read is one read-only
   * transaction that first sets `SET LOCAL statement_timeout` to this many
   * ms, for a client shared with the app that has no timeout. The bound is
   * per statement and a read is a few, so a read stuck behind a migrate's
   * lock holds its connection for a few times this, never forever.
   */
  readonly statementTimeoutMs?: number;
  /**
   * 0 (the default): every call reads. Above 0: a read whose status is ready
   * (neither behind nor tampered, `migrationsProbe`'s rule) is reused for
   * this many ms; a failed read and a not-ready one are never reused, so a
   * deploy's migrate is seen on the next call. Needs `clock`.
   *
   * This stacks on readiness's own `cacheTtlMs`: on a ready answer, a migrate
   * can show up to `cacheTtlMs + okTtlMs` late. Not-ready answers are never
   * kept here, so they add nothing.
   */
  readonly okTtlMs?: number;
  /** Reads `monotonic()` for `okTtlMs`. */
  readonly clock?: { monotonic(): number };
}

const FN = "migrationsReader";

/**
 * A migration-status reader for a readiness probe: what `migrationsProbe`
 * (`./serve`) takes. Driver-agnostic: it reads through any `Transactor`
 * from `./db`. Build it once at boot with sources built once (they hash every
 * file); each call costs two queries per source and rejects as
 * `migrationStatus` does. Refuses at build time (ERR_ROOTSTOCK_MIG_SRC):
 * `statementTimeoutMs` not an integer > 0, `okTtlMs` not a finite number
 * >= 0, or `okTtlMs` above 0 with no `clock`.
 */
export function migrationsReader(
  transactor: Transactor,
  slice: MigrateSlice,
  sources: readonly TrackedSource[],
  opts: MigrationsReaderOptions = {},
): () => Promise<MigrationStatus> {
  assertMigrateSlice(FN, slice);
  const { statementTimeoutMs: timeout, okTtlMs = 0, clock } = opts;
  if (timeout !== undefined && !(Number.isInteger(timeout) && timeout > 0)) {
    fail(`${FN}: statementTimeoutMs must be an integer > 0 — got ${q(timeout)}`);
  }
  if (!(Number.isFinite(okTtlMs) && okTtlMs >= 0)) {
    fail(`${FN}: okTtlMs must be a finite number >= 0 — got ${q(okTtlMs)}`);
  }
  const read =
    timeout === undefined
      ? () => migrationStatus(transactor.sql, slice, sources)
      : () =>
          transactor.begin(async (tx) => {
            await tx.unsafe("SET TRANSACTION READ ONLY");
            await tx.unsafe(`SET LOCAL statement_timeout = ${timeout}`);
            return migrationStatus(tx, slice, sources);
          });
  if (okTtlMs === 0) return read;
  // Still a build-time refusal; the check also narrows `clock` for the cache.
  if (typeof clock?.monotonic !== "function") fail(`${FN}: okTtlMs needs a clock`);
  let cached: { at: number; status: MigrationStatus } | undefined;
  return async () => {
    if (cached && clock.monotonic() - cached.at < okTtlMs) return cached.status;
    cached = undefined;
    const status = await read();
    if (isMigrationReady(status)) cached = { at: clock.monotonic(), status };
    return status;
  };
}
