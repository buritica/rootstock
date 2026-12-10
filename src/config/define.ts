import {
  lockProfileSingle,
  runsJobLocks,
  runsLockTable,
  runsStaleHeartbeat,
  serveDeadlineIdle,
  serveProbeTimeout,
  usageSpendPrices,
} from "./builtin.ts";
import type {
  ClientInput,
  ClientSlice,
  ConcurrencyInput,
  ConcurrencySlice,
  EmbedInput,
  EmbedSlice,
  LockInput,
  LockSlice,
  MigrateInput,
  MigrateSlice,
  QueueInput,
  QueueSlice,
  RunsInput,
  RunsSlice,
  ServeInput,
  ServeSlice,
  SliceParsers,
  UsageInput,
  UsageSlice,
} from "./slices.ts";

export interface Invariant {
  /** Matches [a-z0-9][a-z0-9.-]* and is unique within one config. */
  readonly id: string;
  /** null = holds; a string = the failure message. */
  check(config: RootstockConfig): string | null;
}

export interface RootstockConfigInput {
  client: ClientInput;
  migrate: MigrateInput;
  concurrency: ConcurrencyInput;
  lock?: LockInput;
  queue?: QueueInput;
  runs?: RunsInput;
  usage?: UsageInput;
  serve?: ServeInput;
  embed?: EmbedInput;
  invariants?: readonly Invariant[];
}

declare const rootstockConfigBrand: unique symbol;
export interface RootstockConfig {
  readonly [rootstockConfigBrand]: true;
  readonly client: ClientSlice;
  readonly migrate: MigrateSlice;
  readonly concurrency: ConcurrencySlice;
  readonly lock: LockSlice | null;
  readonly queue: QueueSlice | null;
  readonly runs: RunsSlice | null;
  readonly usage: UsageSlice | null;
  readonly serve: ServeSlice | null;
  readonly embed: EmbedSlice | null;
  /**
   * Every invariant id, in input order, after the built-in ones that apply
   * (`lock-profile-single` when there is a lock; `runs-lock-table`,
   * `runs-job-locks` and `runs-stale-heartbeat` when there is a runs slice;
   * `usage-spend-prices` when the usage slice's spend is in dollars;
   * `serve-deadline-idle` when the serve slice sets both deadlineMs and
   * idleTimeout, and `serve-probe-timeout` when there is a serve slice);
   * all held, or define threw.
   */
  readonly invariants: readonly string[];
}

const built = new WeakSet<object>();

const INPUT_KEYS: readonly string[] = [
  "client",
  "migrate",
  "concurrency",
  "lock",
  "queue",
  "runs",
  "usage",
  "serve",
  "embed",
  "invariants",
];
const INVARIANT_ID = /^[a-z0-9][a-z0-9.-]*$/;

/**
 * True for a config composeRootstockConfig returned, and also while its
 * invariants are being checked, to any code that runs meanwhile (a nested
 * build's checks included); a build that fails takes it back. Taking it back
 * does not reach the slices, whose own brands stay valid, so nothing should
 * keep or start I/O on a config, or a slice of one, that a check was handed.
 */
export function isRootstockConfig(config: unknown): config is RootstockConfig {
  return typeof config === "object" && config !== null && built.has(config);
}

/**
 * Parses each slice, then runs every invariant against the assembled config
 * and reports all failures at once, so fixing one does not reveal the next.
 * The parsers are a parameter so the composition can be tested on its own.
 */
export function composeRootstockConfig(
  parsers: SliceParsers,
  input: RootstockConfigInput,
): RootstockConfig {
  const client = parsers.clientSlice(input.client);
  const migrate = parsers.migrateSlice(input.migrate);
  const concurrency = parsers.concurrencySlice(input.concurrency);
  // An omitted table schema is the schema rootstock's own migrations run in.
  const defaults = { schema: migrate.schema };
  const lock = input.lock === undefined ? null : parsers.lockSlice(input.lock, defaults);
  const queue = input.queue === undefined ? null : parsers.queueSlice(input.queue, defaults);
  // An omitted runs.lockTable is the lock slice's table (§20 A36): the
  // runs-lock-table invariant then catches only an explicit mismatch.
  const runsInput =
    lock !== null &&
    typeof input.runs === "object" &&
    input.runs !== null &&
    !Object.hasOwn(input.runs, "lockTable")
      ? { ...input.runs, lockTable: { schema: lock.table.schema, name: lock.table.name } }
      : input.runs;
  const runs = runsInput === undefined ? null : parsers.runsSlice(runsInput, defaults);
  const usage = input.usage === undefined ? null : parsers.usageSlice(input.usage, defaults);
  const serve = input.serve === undefined ? null : parsers.serveSlice(input.serve);
  // Vector tables are the app's own, so an omitted table schema is "public",
  // not the schema rootstock's migrations run in.
  const embed = input.embed === undefined ? null : parsers.embedSlice(input.embed);

  // A misspelled key would otherwise drop its slice or its invariants and
  // still build green. The value is never echoed, as in every slice parser.
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.includes(key)) {
      throw new Error(`defineRootstockConfig: ${key} is not a known key`);
    }
  }
  if (input.invariants !== undefined && !Array.isArray(input.invariants)) {
    throw new Error(
      `defineRootstockConfig: invariants must be an array — got ${describe(input.invariants)}`,
    );
  }
  // Copied once, so a getter-backed entry is read the same in both passes.
  // The built-in checks run first and their ids come first, so a consumer
  // invariant reusing one is refused as a duplicate.
  const invariants = [
    ...(lock === null ? [] : [lockProfileSingle]),
    ...(runs === null ? [] : [runsLockTable, runsJobLocks, runsStaleHeartbeat]),
    ...(usage?.spend?.unit === "usd" ? [usageSpendPrices] : []),
    ...(serve !== null && serve.deadlineMs !== null && serve.idleTimeout !== null
      ? [serveDeadlineIdle]
      : []),
    ...(serve === null ? [] : [serveProbeTimeout]),
    ...(input.invariants ?? []),
  ];
  const ids: string[] = [];
  for (const inv of invariants) {
    const id = (inv as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || !INVARIANT_ID.test(id) || ids.includes(id)) {
      throw new Error(
        `defineRootstockConfig: invariant id ${JSON.stringify(id)} must match [a-z0-9][a-z0-9.-]* and be unique`,
      );
    }
    ids.push(id);
  }

  // Branded before the checks run, so a check may print the config it is
  // judging; any way out of the checks other than success takes it back.
  const config = deepFreeze({
    client,
    migrate,
    concurrency,
    lock,
    queue,
    runs,
    usage,
    serve,
    embed,
    invariants: ids,
  } satisfies Omit<RootstockConfig, typeof rootstockConfigBrand>);
  built.add(config);
  const branded = config as unknown as RootstockConfig;

  let held = false;
  try {
    const failures: string[] = [];
    const thrown: unknown[] = [];
    for (const [i, inv] of invariants.entries()) {
      let message: unknown;
      let threw = false;
      try {
        message = inv.check(branded);
      } catch (err) {
        // A check that cannot run is a check that did not hold, whatever it threw.
        thrown.push(err);
        message = err;
        threw = true;
      }
      if (threw || message !== null) failures.push(`${ids[i]}: ${describe(message)}`);
    }
    if (failures.length > 0) {
      throw new Error(
        `defineRootstockConfig: ${failures.length} invariant(s) failed — ${failures.join("; ")}`,
        thrown.length > 0 ? { cause: thrown } : undefined,
      );
    }
    held = true;
    return branded;
  } finally {
    if (!held) built.delete(config);
  }
}

/** A failure as text, whatever a check returned or threw; never throws. */
function describe(message: unknown): string {
  try {
    if (typeof message === "string") return message;
    if (message instanceof Error) return String(message.message);
    if (typeof (message as { then?: unknown } | null)?.then === "function") {
      // Swallow a rejection so it does not surface again as an unhandled one.
      (message as PromiseLike<unknown>).then(undefined, () => {});
      return "check returned a Promise; checks must be synchronous";
    }
    return String(message);
  } catch {
    return "a value that cannot be printed";
  }
}

function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (typeof child === "object" && child !== null) deepFreeze(child);
  }
  return Object.freeze(value);
}
