/**
 * The connector host's contract (`docs/connectors.md`): a
 * connector says what the source holds and fetches one record; a loader
 * writes it into the app's tables; the host (`runConnector`) runs the two
 * under the pull runner with listing safety, outage stops and re-drives.
 *
 * Policy stays with the app (wording, thresholds, what a record becomes);
 * this file is the mechanism. Pure: no I/O of its own.
 */
import type { TxSql } from "../db/index.ts";
import { sha256Hex } from "../hash/index.ts";
import type { LoadContext, OwnLoadContext, PullListing, PullRef } from "../runner/index.ts";
import {
  type ArchivalPolicy,
  decideArchival,
  type HeldRef,
  type ReconcileCounts,
} from "./archival.ts";
import { contentHashOf, type SourceRecord } from "./record.ts";

// ---------------------------------------------------------------------------
// Refs, docs, listings
// ---------------------------------------------------------------------------

/** A ref that carries the cursor to store once a batch ending in it commits. */
export interface ConnectorRef extends PullRef {
  readonly cursor: unknown;
}

/**
 * The wire record: a `SourceRecord` the runner can match back to its ref.
 * The only doc shape that crosses a wire; an in-process connector may fetch
 * its own type.
 */
export type SourceDoc = SourceRecord & { readonly externalId: string };

export const FAILURE_KINDS = Object.freeze([
  "transient",
  "throttled",
  "exhausted",
  "gone",
  "denied",
  "bad-record",
] as const);

/** What a fetch failure means for the run (`Connector.classify`). */
export type FailureKind = (typeof FAILURE_KINDS)[number];

/**
 * What one listing says about the source. Completeness, presence and
 * removal are the connector's to say: the host never infers them.
 */
export interface ConnectorListing<Ref extends PullRef = ConnectorRef> extends PullListing<Ref> {
  /**
   * Ids the source showed this run but the refs do not carry (excluded,
   * unplaceable, behind the resume cursor): added to the refs' ids, which
   * are always present.
   */
  readonly present?: ReadonlySet<string>;
  /** Ids the source itself says are gone (trashed, a delete event): evidence, not absence. */
  readonly gone?: readonly string[];
  /** Absence from `present` means removal only when this is `true`. */
  readonly complete: true | { readonly complete: false; readonly reason: string };
  /** The source is provably empty (not revoked, not unmounted). Only the connector can say. */
  readonly empty?: "declared";
}

/** `"incremental"` lists from the stored cursor; `"sweep"` lists from none and stores no cursor. */
export type ListMode = "incremental" | "sweep";

// ---------------------------------------------------------------------------
// Hash rules
// ---------------------------------------------------------------------------

/**
 * How a connector's `contentHash` is made. The runner only compares hashes
 * for equality, so in-process any rule works. `verify` checks a record
 * against its hash: the pull loader checks every fetched doc with it, and a
 * door checks a record it did not fetch.
 */
export interface HashRule {
  readonly name: string;
  readonly verify?: (doc: SourceRecord) => boolean;
}

/** `contentHashOf` over title, body, url, updatedAt and meta: everything a mapping may read. */
export const fieldsV1: HashRule = Object.freeze({
  name: "fields-v1",
  verify: (d: SourceRecord) => contentHashOf(d) === d.contentHash,
});

/** sha256 of the body's UTF-8 bytes, lowercase hex. */
export const bodySha256V1: HashRule = Object.freeze({
  name: "body-sha256-v1",
  verify: (d: SourceRecord) => sha256Hex(d.body) === d.contentHash,
});

/** A version stamp the source gives (an edit time, a revision id): nothing to verify. */
export function opaque(name: string): HashRule {
  if (typeof name !== "string" || name === "") {
    throw new Error(`opaque(): name must be a non-empty string, got ${String(name)}`);
  }
  return Object.freeze({ name: `opaque:${name}` });
}

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

export interface Connector<
  Ref extends PullRef = ConnectorRef,
  Doc extends { externalId: string; contentHash: string } = SourceDoc,
> {
  /** The surface every record of this connector carries. */
  readonly surface: string;
  /**
   * Static promises: `list` honours a cursor; a listing can ever be complete.
   * The host refuses `complete: true` from a connector that can't be complete.
   */
  // ponytail: incremental is declared, not read; the host reads it when it picks a list mode by capability
  readonly capabilities: { readonly incremental: boolean; readonly canBeComplete: boolean };
  readonly hashRule: HashRule;
  /**
   * `cursor` is undefined when none is stored and on a sweep. Must say
   * `complete`; a listing from a cursor is normally not.
   */
  list(cursor: unknown, mode: ListMode): Promise<ConnectorListing<Ref>>;
  /** The cursor once a batch ending in `ref` commits (see `PullSource.cursorOf`). */
  cursorOf(ref: Ref): unknown;
  fetch: (ref: Ref) => Promise<Doc>;
  /** Is this id still there? One cheap read; listing safety's confirm stage. */
  confirm?(id: string): Promise<"present" | "gone" | "unknown">;
  /** A ref for an id it did not list (a quarantined id re-driven); null when it cannot make one. */
  refOf?(id: string): Promise<Ref | null>;
  /** What a thrown fetch error means. Absent: every failure is `transient`. */
  classify?(err: unknown): FailureKind;
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

/** What a loader session learns about its run. */
export interface LoaderRun {
  readonly job: string;
  readonly runId: string;
  readonly mode: string;
  readonly listMode: ListMode;
  /** The run's listing once it is read (null before), so a load can read what the listing resolved. */
  readonly listing: Readonly<ConnectorListing<PullRef>> | null;
}

/** The batch transaction a load writes in: its savepoint, and the driver's native handle. */
export interface BatchHandle<N> {
  readonly sql: TxSql<N>;
  readonly native: N;
}

/** One run's view of the loader: state that lives for the run (claims, what `existing` read). */
export interface LoaderSession<Doc, N = unknown> {
  /**
   * The stored hash per id, outside any transaction. A hash only for a
   * record fully loaded; null: known, must load again; absent: no row.
   */
  existing(ids: readonly string[]): Promise<ReadonlyMap<string, string | null>>;
  /** A rename claim, in its own savepoint: true treats the doc as unchanged. */
  tryRepoint?(doc: Doc, ctx: LoadContext, h: BatchHandle<N>): Promise<boolean>;
  /** What `load` would do, in a read-only transaction always rolled back. */
  planLoad?(doc: Doc, ctx: LoadContext, h: BatchHandle<N>): Promise<unknown>;
  /** Writes one doc in its own savepoint of the batch transaction. A throw quarantines it. */
  load(doc: Doc, ctx: LoadContext, h: BatchHandle<N>): Promise<void>;
  /**
   * After each batch commits or rolls back, with the ids this session
   * loaded or claimed in it: release claims, flush counters. May be async;
   * the host does not wait for it before the next batch, awaits every call
   * before the run returns, and ignores a throw or rejection.
   */
  settled?(s: {
    readonly committed: boolean;
    readonly ids: readonly string[];
  }): void | Promise<void>;
}

/** A held record, counted in the brake's unit (`weight`, default 1: parts for a split file). */
export type WeightedHeld = HeldRef & { readonly weight?: number };

/** What listing safety decided to write. */
export interface ApplyDecision {
  readonly park: readonly string[];
  readonly unpark: readonly string[];
  /** Absent ids past grace, then confirmed when confirm ran. */
  readonly archive: readonly string[];
  /** Held ids the source said are gone (`listing.gone`). */
  readonly gone: readonly string[];
}

/**
 * One run's view of an own-commit loader. The rules a crash between two
 * commits asks of it are on `OwnPullSource` (`runner`): the stored hash is
 * cleared by the load's first commit and written by its last, and each of
 * its transactions ends with `ctx.ensureExclusive()`.
 */
export interface OwnLoaderSession<Doc> {
  /** As `LoaderSession.existing`: a hash only for a record fully loaded. */
  existing(ids: readonly string[]): Promise<ReadonlyMap<string, string | null>>;
  /** What `load` would do, writing nothing. */
  planLoad?(doc: Doc, ctx: LoadContext): Promise<unknown>;
  /**
   * Writes one doc in as many transactions as it needs. A throw quarantines
   * the doc; what it already committed stays. With `fetchConcurrency` over 1
   * it is called for several docs at once.
   */
  load(doc: Doc, ctx: OwnLoadContext): Promise<void>;
  /**
   * After each load, with its one id: `committed` is false when it threw.
   * Called before the runner's own row for the record, and awaited before
   * the run returns; a throw or rejection is ignored.
   */
  settled?(s: {
    readonly committed: boolean;
    readonly ids: readonly string[];
  }): void | Promise<void>;
}

/** What every loader has, whichever way it commits. */
export interface LoaderBase {
  readonly surface: string;
  /** Largest batch this loader takes; the host refuses a larger `batchSize`. */
  readonly maxBatch?: number;
  /**
   * The rule the loader checks each doc by. When given, the host refuses a
   * connector whose `hashRule` names a different rule.
   */
  readonly hashRule?: HashRule;
  /** What the app holds for this surface, for listing safety. Required with a listing policy. */
  held?(): Promise<readonly WeightedHeld[]>;
  /**
   * Writes a decision. Opens its own transaction and calls
   * `ctx.ensureExclusive()` as that transaction's last statement.
   */
  applyArchival?(
    d: ApplyDecision,
    ctx: { ensureExclusive(): Promise<void> },
  ): Promise<ReconcileCounts>;
}

/** A loader whose every load runs in the runner's batch transaction. */
export interface Loader<Doc, N = unknown> extends LoaderBase {
  readonly commit: "batch";
  open(run: LoaderRun): LoaderSession<Doc, N>;
}

/**
 * A loader that writes each record in its own transactions, for records too
 * large for one. Only `runConnector` and `planConnector` take one.
 */
export interface OwnLoader<Doc> extends LoaderBase {
  readonly commit: "own";
  open(run: LoaderRun): OwnLoaderSession<Doc>;
}

// ---------------------------------------------------------------------------
// Listing safety: one ordered pipeline
// ---------------------------------------------------------------------------

export interface ListingPolicy {
  /** Grace and the proportional brake. */
  readonly archival: ArchivalPolicy;
  /** `listing.gone`: archive outright (default) or count it in the brake. */
  readonly evidence?: "archive" | "brake";
  /** Confirm each planned archive with `connector.confirm`; only `"gone"` survives. Default false. */
  readonly confirm?: boolean;
  /** Allow a pass that archives every held record. Default false: refused. */
  readonly allowAllVanished?: boolean;
  /** A refused pass fails the run (default) or only notes the refusal on the row. */
  readonly onRefused?: "fail" | "note";
  /** Archive past the brake when `given`, recording `flag` on the run first. */
  readonly override?: { readonly flag: string; readonly given: boolean };
}

export type RefusalReason = "empty" | "brake" | "all-vanished";

/** The pipeline's answer: what to write, and what it refused or skipped. */
export interface ListingDecision {
  readonly apply: ApplyDecision;
  /**
   * Set when the pass was refused. `empty` and `brake` drop the absence half
   * whole (archive, park, unpark); evidence `gone` still applies unless the
   * brake counted it. `all-vanished` drops the archive but keeps park and
   * unpark; evidence `gone` still applies unless it alone covers every held id.
   */
  readonly refused?: {
    readonly reason: RefusalReason;
    readonly planned: number;
    readonly held: number;
  };
  /** The listing was not complete: nothing was archived by absence. */
  readonly incomplete?: string;
  /** The brake refused, and the override let it through. */
  readonly overridden?: true;
  /**
   * Weighted: what would be archived (absence past grace, plus brake-counted
   * evidence; on an `empty` refusal, every absent held id, grace not applied),
   * and what is held.
   */
  readonly planned: number;
  readonly held: number;
  /**
   * Ids absence would archive, past grace and before confirm (empty when the
   * listing was not complete; on an `empty` refusal, every absent held id,
   * grace not applied).
   */
  readonly candidates: readonly string[];
  /** Candidates `confirm` answered present or unknown for, or threw on (kept). */
  readonly kept: readonly string[];
}

const EMPTY_APPLY: ApplyDecision = Object.freeze({
  park: [],
  unpark: [],
  archive: [],
  gone: [],
});

function weigh(held: readonly WeightedHeld[]): (ids: Iterable<string>) => number {
  const w = new Map(held.map((h) => [h.nativeId, h.weight ?? 1]));
  return (ids) => {
    let n = 0;
    for (const id of ids) n += w.get(id) ?? 0;
    return n;
  };
}

/**
 * The listing-safety pipeline, in order: evidence, completeness, decide
 * (grace and brake, counted in weight), confirm, all vanished. Writes
 * nothing; `apply` is what `Loader.applyArchival` should write. A brake
 * refusal with `override.given` lets the pass through, marked `overridden`
 * (the caller records the flag before applying).
 */
export async function decideListing(a: {
  readonly held: readonly WeightedHeld[];
  readonly listing: Pick<
    ConnectorListing<PullRef>,
    "refs" | "present" | "gone" | "complete" | "empty"
  >;
  readonly policy: ListingPolicy;
  readonly nowMs: number;
  readonly confirm?: (id: string) => Promise<"present" | "gone" | "unknown">;
}): Promise<ListingDecision> {
  const { held, listing, policy } = a;
  for (const h of held) {
    const w = h.weight ?? 1;
    if (!Number.isFinite(w) || w < 0) {
      throw new Error(
        `decideListing: weight of ${h.nativeId} must be a finite number >= 0, got ${w}`,
      );
    }
  }
  const weight = weigh(held);
  const heldIds = new Set(held.map((h) => h.nativeId));
  const heldW = weight(heldIds);
  const present = new Set(listing.refs.map((r) => r.externalId));
  for (const id of listing.present ?? []) present.add(id);
  const result = (
    apply: ApplyDecision,
    planned: number,
    extra: Partial<ListingDecision> = {},
  ): ListingDecision => ({ apply, planned, held: heldW, candidates: [], kept: [], ...extra });
  const refused = (reason: RefusalReason, planned: number, extra: Partial<ListingDecision> = {}) =>
    result(EMPTY_APPLY, planned, { refused: { reason, planned, held: heldW }, ...extra });

  // 1. Evidence: held ids the source says are gone (and did not list).
  const gone = [...new Set(listing.gone ?? [])].filter((id) => heldIds.has(id) && !present.has(id));
  const braked = policy.evidence === "brake" ? gone : [];
  /** The brake over `planned`: "pass" passes, "override" passes marked, "refused" stops. */
  const brake = (planned: number): "pass" | "override" | "refused" => {
    if (planned === 0 || !policy.archival.wouldRefuse({ planned, held: heldW })) return "pass";
    return policy.override?.given === true ? "override" : "refused";
  };
  /**
   * All vanished: what the pass would archive (absence plus evidence) covers
   * every held id, and neither the policy nor the connector allows it. A
   * refusal drops the archive, keeps park and unpark, and keeps evidence
   * unless it alone covers every held id.
   */
  const covers = (ids: Iterable<string>): boolean => {
    const s = new Set(ids);
    for (const id of heldIds) if (!s.has(id)) return false;
    return true;
  };
  const allVanished = (
    apply: ApplyDecision,
    planned: number,
    extra: Partial<ListingDecision>,
  ): ListingDecision | null => {
    if (
      heldIds.size === 0 ||
      policy.allowAllVanished === true ||
      listing.empty === "declared" ||
      !covers([...apply.archive, ...apply.gone])
    ) {
      return null;
    }
    return result({ ...apply, archive: [], gone: covers(apply.gone) ? [] : apply.gone }, planned, {
      ...extra,
      refused: { reason: "all-vanished", planned, held: heldW },
    });
  };

  // 2. Completeness: nothing is archived by absence.
  if (listing.complete !== true) {
    const incomplete = listing.complete?.reason ?? "incomplete";
    const planned = weight(braked);
    const b = brake(planned);
    if (b === "refused") return refused("brake", planned, { incomplete });
    const apply = { ...EMPTY_APPLY, gone };
    return (
      allVanished(apply, planned, { incomplete }) ??
      result(apply, planned, {
        incomplete,
        ...(b === "override" ? { overridden: true as const } : {}),
      })
    );
  }

  // 3. Decide: grace over what is held and not gone; the brake counts weight.
  const goneSet = new Set(gone);
  const rest = held.filter((h) => !goneSet.has(h.nativeId));
  const decision = decideArchival(rest, present, {
    complete: true,
    // Only the connector lifts the empty refusal: a revoked share lists empty too,
    // and confirm cannot tell, so it runs only past this check.
    declaredEmpty: listing.empty === "declared",
    nowMs: a.nowMs,
    policy: { graceMs: policy.archival.graceMs, wouldRefuse: () => false },
  });
  if (decision.kind === "refused") {
    // Only "empty" can come back: the listing is complete and the brake is ours.
    const absent = rest.filter((h) => !present.has(h.nativeId)).map((h) => h.nativeId);
    return refused("empty", weight(absent), {
      apply: { ...EMPTY_APPLY, gone: braked.length > 0 ? [] : gone },
      candidates: absent,
    });
  }
  const planned = weight(decision.archive) + weight(braked);
  const b = brake(planned);
  if (b === "refused") {
    // Evidence outside the brake still applies.
    return refused("brake", planned, {
      apply: { ...EMPTY_APPLY, gone: braked.length > 0 ? [] : gone },
      candidates: decision.archive,
    });
  }

  // 4. Confirm, after the brake, so a refused pass pays no requests. A throw is "unknown".
  let archive = decision.archive;
  const kept: string[] = [];
  if (policy.confirm === true && a.confirm !== undefined && archive.length > 0) {
    const ask = a.confirm;
    const confirmed: string[] = [];
    for (const id of archive) {
      let answer: "present" | "gone" | "unknown";
      try {
        answer = await ask(id);
      } catch {
        answer = "unknown";
      }
      if (answer === "gone") confirmed.push(id);
      else kept.push(id);
    }
    archive = confirmed;
  }

  // 5. All vanished: a pass that leaves nothing held is refused unless allowed or declared.
  const apply = { park: decision.park, unpark: decision.unpark, archive, gone };
  const extra = {
    candidates: decision.archive,
    kept,
    ...(b === "override" ? { overridden: true as const } : {}),
  };
  return allVanished(apply, planned, extra) ?? result(apply, planned, extra);
}

// ---------------------------------------------------------------------------
// Outage breaker
// ---------------------------------------------------------------------------

export interface OutageState {
  /** Counted failures in a row. */
  readonly streak: number;
  /** Refs quarantined without a request once stopped, across every run sharing the breaker. */
  readonly skipped: number;
  readonly lastError: string;
  readonly stopped: boolean;
  /** The job whose fetch tripped it; "" until then. */
  readonly trippedBy: string;
}

export interface OutageBreakerOptions {
  /** Counted failures in a row that stop fetching (1–1 000 000). */
  readonly limit: number;
  /** An error's text for `lastError`; default its message (also used when this throws). */
  readonly describe?: (err: unknown) => string;
  /** The error a skipped ref is quarantined with; default rootstock's text. */
  readonly skipError?: (s: OutageState) => Error;
  /**
   * Once, when it trips (after the trip is recorded): the ref whose failure
   * tripped it. May be async; a throw or rejection is caught and ignored.
   */
  readonly onTrip?: (s: OutageState & { readonly externalId: string }) => void | Promise<void>;
}

/**
 * Fetch failures in a row, shared by every run given it (one per app run,
 * across instances). `transient` and `throttled` count, a success resets,
 * `exhausted` trips at once, `gone`, `denied` and `bad-record` neither count
 * nor reset. Once tripped, every later fetch is quarantined without a request
 * and the host skips listing safety.
 */
export interface OutageBreaker {
  readonly state: OutageState;
  /** Throws `skipError` (counting a skip) when stopped. */
  before(): void;
  /** One fetch's outcome. */
  outcome(job: string, externalId: string, kind: FailureKind | "ok", err?: unknown): void;
}

export function outageBreaker(o: OutageBreakerOptions): OutageBreaker {
  if (!Number.isInteger(o.limit) || o.limit < 1 || o.limit > 1_000_000) {
    throw new Error(
      `outageBreaker(): limit must be an integer in 1–1000000, got ${String(o.limit)}`,
    );
  }
  const s = { streak: 0, skipped: 0, lastError: "", stopped: false, trippedBy: "" };
  const describeDefault = (err: unknown): string => {
    try {
      return err instanceof Error ? err.message : String(err);
    } catch {
      return "unprintable error";
    }
  };
  const describe = (err: unknown): string => {
    if (o.describe === undefined) return describeDefault(err);
    try {
      return o.describe(err);
    } catch {
      return describeDefault(err);
    }
  };
  const snapshot = (): OutageState => Object.freeze({ ...s });
  const trip = (job: string, externalId: string): void => {
    s.stopped = true;
    s.trippedBy = job;
    try {
      const r = o.onTrip?.({ ...snapshot(), externalId });
      Promise.resolve(r).catch(() => {});
    } catch {
      // The trip is recorded; the app's hook failing must not replace the fetch error.
    }
  };
  return {
    get state() {
      return snapshot();
    },
    before() {
      if (!s.stopped) return;
      s.skipped += 1;
      throw o.skipError
        ? o.skipError(snapshot())
        : new Error(
            `not fetched: the outage breaker tripped in ${s.trippedBy} after ${s.streak} failed reads in a row`,
          );
    },
    outcome(job, externalId, kind, err) {
      if (s.stopped) return;
      if (kind === "ok") {
        s.streak = 0;
        return;
      }
      if (kind === "gone" || kind === "denied" || kind === "bad-record") return;
      s.streak += 1;
      s.lastError = describe(err);
      if (kind === "exhausted" || s.streak >= o.limit) trip(job, externalId);
    },
  };
}
