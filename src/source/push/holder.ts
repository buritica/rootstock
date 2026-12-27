/**
 * `runHolder`: one pass of a holder. A connector says what the source holds;
 * the holder sends the app its complete listing (the manifest), learns which
 * records the app lacks, and pushes those. It is `runConnector`'s counterpart
 * for a source only this process can reach: same connector, but the loader
 * runs in the app, on the other side of the push door.
 *
 * THE ORDER IS THE POINT. The manifest goes first and no body goes ahead of
 * one that owes the app a removal, so a renamed record's old id is already
 * missing when its new id arrives and the app repoints it instead of making
 * a second copy.
 *
 * WHAT IT REMEMBERS is a hash and the app's last verdict per id, in the
 * holder's own store (`HolderState`). Losing it costs one manifest: an empty
 * state seeds itself from the app's `stale` list.
 *
 * It alerts nobody, schedules nothing and keeps nothing in memory between
 * passes. The report says what happened; what to say about it, and when to
 * run again, is the app's.
 */
import type { PullRef } from "../../runner/index.ts";
import type { Connector, ConnectorListing } from "../connector.ts";
import {
  batchRecords,
  DEFAULT_PUSH_LIMITS,
  type HolderManifestEntry,
  type HolderRecord,
  type ManifestOutcome,
  PUSH_STATUSES,
  type PushClient,
  type PushFailure,
  type RecordVerdict,
} from "./client.ts";

/** What the holder keeps per record. */
export interface HolderRow {
  readonly id: string;
  /** The hash the verdict was given for. */
  readonly contentHash: string;
  /** The app's last verdict. A word outside `PUSH_STATUSES`, or no verdict at all, is stored as `error`. */
  readonly status: HolderStatus;
  /** Epoch ms of the pass that last confirmed the row. */
  readonly at: number;
}

export type HolderStatus = (typeof PUSH_STATUSES)[number];

/** `last_manifest_at`: when the app last took a manifest. `manifest_owed`: when a removal was noticed that no manifest has reported yet. */
export type HolderMark = "last_manifest_at" | "manifest_owed";

/**
 * The holder's own store. Answers may be plain values or promises, so a
 * synchronous store fits. One pass at a time per state: two at once would
 * each decide from a listing the other is changing.
 */
export interface HolderState {
  load(): ReadonlyMap<string, HolderRow> | Promise<ReadonlyMap<string, HolderRow>>;
  /** All the rows or none of them. */
  put(rows: readonly HolderRow[]): void | Promise<void>;
  forget(ids: readonly string[]): void | Promise<void>;
  getMark(mark: HolderMark): number | null | Promise<number | null>;
  /** `null` clears it. */
  setMark(mark: HolderMark, at: number | null): void | Promise<void>;
}

/** A state that lives in memory: every fresh one makes the next pass a first pass, which is all a small source needs. */
export function memoryHolderState(): HolderState {
  const rows = new Map<string, HolderRow>();
  const marks = new Map<HolderMark, number>();
  return {
    load: () => new Map(rows),
    put: (given) => {
      for (const row of given) rows.set(row.id, row);
    },
    forget: (ids) => {
      for (const id of ids) rows.delete(id);
    },
    getMark: (mark) => marks.get(mark) ?? null,
    setMark: (mark, at) => {
      if (at === null) marks.delete(mark);
      else marks.set(mark, at);
    },
  };
}

/** The connector half a holder runs. */
export type HolderConnector<
  Ref extends PullRef,
  Doc extends { externalId: string; contentHash: string },
> = Pick<Connector<Ref, Doc>, "surface" | "list" | "fetch" | "refOf">;

export interface HolderArgs<
  Ref extends PullRef,
  Doc extends { externalId: string; contentHash: string },
> {
  /**
   * Listed with no cursor, as a sweep. Each ref must carry its current
   * `contentHash`. An id in `present` with no ref is there but was not
   * looked at (an incremental pass, a file that cannot be read just now): it
   * stays in the manifest at the hash the state holds. A state row that is
   * neither is a removal once the listing is `complete`, so a connector that
   * doubts what it saw (a mass of missing files) says it is not, and one
   * that can never be complete cannot be held: its first pass sends nothing.
   * `refOf` lets the app ask for an id the listing gave no ref for.
   */
  readonly connector: HolderConnector<Ref, Doc>;
  /** The record as it goes over the wire. */
  readonly toRecord: (doc: Doc) => HolderRecord;
  readonly client: Pick<PushClient, "pushRecords" | "pushManifest">;
  readonly state: HolderState;
  /** Epoch ms. */
  readonly now: () => number;
  /**
   * The least time between two manifests nothing forces; default 0, one per
   * pass. A first pass and a removal always send one. The manifest is also
   * the app's sign that the holder is alive, so keep this under its alarm.
   */
  readonly manifestEveryMs?: number;
  /** The most records one pass pushes; the rest are `deferred`. Default: no limit. */
  readonly maxRecords?: number;
  /** The app's ceilings, the client's own. Default `DEFAULT_PUSH_LIMITS`. */
  readonly limits?: { readonly maxRecords: number; readonly maxBodyBytes: number };
  /** After a fetch threw: the app's log line. A throw or rejection here is ignored. */
  readonly onFetchError?: (id: string, err: unknown) => void | Promise<void>;
}

export type HolderManifestReport =
  | {
      readonly sent: true;
      /** The manifest said the source is empty. */
      readonly emptied: boolean;
      readonly outcome: ManifestOutcome;
    }
  | {
      readonly sent: false;
      /** `empty`: nothing is listed and the connector did not declare the source empty. */
      readonly why: "not-due" | "incomplete" | "empty";
      /** The connector's reason, for `incomplete`. */
      readonly detail?: string;
    };

export interface HolderReport {
  /** The state was empty when the pass began. */
  readonly firstPass: boolean;
  readonly manifest: HolderManifestReport;
  /** Rows recorded as held by the app without a push, on a first pass. */
  readonly seeded: number;
  /** Ids that left the source and were dropped from the state. */
  readonly removed: readonly string[];
  /** Ids present that no manifest can name, having neither a ref nor a stored hash. */
  readonly unhashed: readonly string[];
  /** Ids this pass set out to push. */
  readonly selected: readonly string[];
  /** One per record the app answered for. */
  readonly verdicts: readonly RecordVerdict[];
  /** Per status word, every word of the contract present; others count under `other`. */
  readonly counts: Readonly<Record<string, number>>;
  /** The records push that failed and ended the pass. */
  readonly failure: PushFailure | null;
  /**
   * Selected ids with no verdict, by why. An incremental caller looks at
   * these again next pass; a full listing finds them by itself.
   */
  readonly unsettled: {
    /** Kept back: the app has not been told of a removal, or of the first listing. */
    readonly held: readonly string[];
    /** Past `maxRecords`. */
    readonly deferred: readonly string[];
    /** The fetch threw, or the app asked for an id `refOf` could not make a ref for. */
    readonly unread: readonly string[];
    /** Over the body ceiling alone: no later pass can push it at this size. */
    readonly oversize: readonly string[];
    /** In the batch that failed, or after it. */
    readonly unsent: readonly string[];
    /** Sent in a batch that landed, but the app's answer named no verdict for it: stored as `error`, pushed again. */
    readonly unanswered: readonly string[];
  };
}

/** A verdict that did not land: pushed again though the hash is the same. */
const OWED: ReadonlySet<HolderStatus> = new Set(["retry", "error"]);

const isStatus = (word: string | undefined): word is HolderStatus =>
  (PUSH_STATUSES as readonly string[]).includes(word ?? "");

function inputError(what: string): Error {
  return new Error(`runHolder: ${what}`);
}

function checkArgs(o: { manifestEveryMs: number; maxRecords: number }): void {
  if (!(o.manifestEveryMs >= 0)) {
    throw inputError(`manifestEveryMs must be 0 or more, got ${o.manifestEveryMs}`);
  }
  if (!(o.maxRecords >= 1)) {
    throw inputError(`maxRecords must be 1 or more, got ${o.maxRecords}`);
  }
}

/** The refs by id, each with its hash. */
function hashedRefs<Ref extends PullRef>(
  refs: readonly Ref[],
): Map<string, { readonly ref: Ref; readonly contentHash: string }> {
  const out = new Map<string, { readonly ref: Ref; readonly contentHash: string }>();
  for (const ref of refs) {
    // Left out, the record would look unchanged for ever.
    if (!ref.contentHash) throw inputError(`ref ${ref.externalId} has no contentHash`);
    out.set(ref.externalId, { ref, contentHash: ref.contentHash });
  }
  return out;
}

/** Why this listing may not be sent as the complete one, or null when it may. */
function unsendable<Ref extends PullRef>(
  listing: ConnectorListing<Ref>,
  o: { presentCount: number; unhashedCount: number; firstPass: boolean },
): Extract<HolderManifestReport, { sent: false }> | null {
  if (listing.complete !== true) {
    return { sent: false, why: "incomplete", detail: listing.complete.reason };
  }
  // With no state, an id the listing gives no hash for may be one the app
  // holds: leaving it out of the manifest would read as its removal. Later,
  // every id the app was ever answered for has a row, so one with no hash is
  // one the app never had.
  if (o.firstPass && o.unhashedCount > 0) {
    const ids = o.unhashedCount === 1 ? "1 present id has" : `${o.unhashedCount} present ids have`;
    return { sent: false, why: "incomplete", detail: `${ids} no hash on a first pass` };
  }
  if (o.presentCount === 0 && listing.empty !== "declared") return { sent: false, why: "empty" };
  return null;
}

/**
 * Runs one pass. Throws what the connector's `list`, `toRecord` or the state
 * throws; a push that fails is in the report. A batch's rows are stored with
 * no verdict (`error`) before it is pushed and with the app's verdicts after, so a
 * pass that dies pushes its last batch again and is told `unchanged`, and an
 * id the app may hold always has a row.
 */
export async function runHolder<
  Ref extends PullRef,
  Doc extends { externalId: string; contentHash: string },
>(args: HolderArgs<Ref, Doc>): Promise<HolderReport> {
  const { connector, client, state } = args;
  const limits = args.limits ?? DEFAULT_PUSH_LIMITS;
  const manifestEveryMs = args.manifestEveryMs ?? 0;
  const maxRecords = args.maxRecords ?? Number.POSITIVE_INFINITY;
  checkArgs({ manifestEveryMs, maxRecords });

  // Before the listing: a record that changes while the pass runs is newer
  // than its row, so a caller comparing times looks at it again.
  const at = args.now();
  const known = await state.load();
  const firstPass = known.size === 0;
  const listing = await connector.list(undefined, "sweep");
  const refs = hashedRefs(listing.refs);
  const gone = new Set(listing.gone);
  const present = new Set([...refs.keys(), ...(listing.present ?? [])]);
  for (const id of gone) present.delete(id);

  // --- The manifest ---------------------------------------------------------
  const entries: HolderManifestEntry[] = [];
  const unhashed: string[] = [];
  for (const id of present) {
    const contentHash = refs.get(id)?.contentHash ?? known.get(id)?.contentHash;
    if (contentHash) entries.push({ id, contentHash });
    else unhashed.push(id);
  }
  const notSendable = unsendable(listing, {
    presentCount: present.size,
    unhashedCount: unhashed.length,
    firstPass,
  });
  // Absence proves a removal only in a listing that may be sent; without one
  // the ids the source itself calls gone wait for the next pass, rows and all.
  const removed = notSendable ? [] : [...known.keys()].filter((id) => !present.has(id));
  const unreported = notSendable !== null && [...gone].some((id) => known.has(id));
  if (removed.length > 0) {
    // The mark first: dying between the two leaves a manifest too many, not a removal nobody reports.
    await state.setMark("manifest_owed", at);
    await state.forget(removed);
  }
  const owed = (await state.getMark("manifest_owed")) !== null;
  const last = await state.getMark("last_manifest_at");
  const due = firstPass || owed || last === null || at - last >= manifestEveryMs;

  let manifest: HolderManifestReport = notSendable ?? { sent: false, why: "not-due" };
  if (!notSendable && due) {
    // `present`, not `entries`: a source of unhashed records is not empty.
    const emptied = present.size === 0;
    const outcome = await client.pushManifest(
      connector.surface,
      entries,
      emptied ? { emptied } : {},
    );
    manifest = { sent: true, emptied, outcome };
    if (outcome.ok) {
      await state.setMark("last_manifest_at", at);
      await state.setMark("manifest_owed", null);
    }
  }
  const answer = manifest.sent && manifest.outcome.ok ? manifest.outcome : null;

  // --- What to push ---------------------------------------------------------
  const stale = new Set(answer?.stale);
  // On a first pass a full `stale` list is everything the app lacks.
  const seeding = firstPass && answer !== null && !answer.staleTruncated;
  const { selected, settled } = selectForPush({ refs, present, known, stale, seeding, at });
  await state.put(settled);

  const mayPush = answer !== null || !(firstPass || owed || unreported);
  const sending = mayPush ? selected.slice(0, maxRecords) : [];
  const pushed = await pushSelected(args, sending, refs, limits, at);

  return {
    firstPass,
    manifest,
    seeded: seeding ? settled.length : 0,
    removed,
    unhashed,
    selected,
    verdicts: pushed.verdicts,
    counts: pushed.counts,
    failure: pushed.failure,
    unsettled: {
      held: mayPush ? [] : selected,
      deferred: mayPush ? selected.slice(sending.length) : [],
      unread: pushed.unread,
      oversize: pushed.oversize,
      unsent: pushed.unsent,
      unanswered: pushed.unanswered,
    },
  };
}

/** The ids to push, in order, and the rows of the listed records that need no push. */
function selectForPush(o: {
  refs: ReadonlyMap<string, { readonly contentHash: string }>;
  present: ReadonlySet<string>;
  known: ReadonlyMap<string, HolderRow>;
  stale: ReadonlySet<string>;
  seeding: boolean;
  at: number;
}): { selected: string[]; settled: HolderRow[] } {
  const selected: string[] = [];
  const settled: HolderRow[] = [];
  for (const [id, { contentHash }] of o.refs) {
    if (!o.present.has(id)) continue;
    const row = o.known.get(id);
    const changed = row === undefined || row.contentHash !== contentHash || OWED.has(row.status);
    if (o.stale.has(id) || (changed && !o.seeding)) selected.push(id);
    else settled.push({ id, contentHash, status: row?.status ?? "unchanged", at: o.at });
  }
  // The app may lack a record this pass did not look at.
  for (const id of o.stale) if (o.present.has(id) && !o.refs.has(id)) selected.push(id);
  return { selected, settled };
}

interface Pushed {
  verdicts: RecordVerdict[];
  counts: Record<string, number>;
  failure: PushFailure | null;
  unread: string[];
  oversize: string[];
  unsent: string[];
  unanswered: string[];
}

/** Fetches and pushes `ids` in order, one request's worth in memory at a time, storing each batch's verdicts as it lands. */
async function pushSelected<
  Ref extends PullRef,
  Doc extends { externalId: string; contentHash: string },
>(
  args: HolderArgs<Ref, Doc>,
  ids: readonly string[],
  refs: ReadonlyMap<string, { readonly ref: Ref }>,
  limits: { readonly maxRecords: number; readonly maxBodyBytes: number },
  at: number,
): Promise<Pushed> {
  const out: Pushed = {
    verdicts: [],
    counts: Object.fromEntries(PUSH_STATUSES.map((s) => [s, 0])),
    failure: null,
    unread: [],
    oversize: [],
    unsent: [],
    unanswered: [],
  };
  for (let i = 0; i < ids.length; i += limits.maxRecords) {
    const records: HolderRecord[] = [];
    for (const id of ids.slice(i, i + limits.maxRecords)) {
      const doc = await fetchDoc(args, id, refs.get(id)?.ref);
      if (doc) records.push(args.toRecord(doc));
      else out.unread.push(id);
    }
    const { batches, oversize } = batchRecords(records, limits);
    out.oversize.push(...oversize.map((r) => r.id));
    for (const [n, batch] of batches.entries()) {
      // Before the push, with no verdict (`error`, as HolderRow says): a pass
      // that dies after the app took the batch still leaves a row for every
      // id the app may now hold, so a later removal of one is noticed and
      // reported ahead of any body.
      await args.state.put(
        batch.map((r) => ({ id: r.id, contentHash: r.contentHash, status: "error", at })),
      );
      const answer = await args.client.pushRecords(args.connector.surface, batch);
      if (!answer.ok) {
        // The rest would meet the same answer: a refusal is nearly always the app, not the record.
        out.failure = answer;
        out.unsent.push(...batches.slice(n).flatMap((b) => b.map((r) => r.id)));
        out.unsent.push(...ids.slice(i + limits.maxRecords));
        return out;
      }
      const words = new Map(answer.results.map((r) => [r.id, r.status]));
      await args.state.put(
        batch.map((r) => {
          const word = words.get(r.id);
          if (word === undefined) out.unanswered.push(r.id);
          return {
            id: r.id,
            contentHash: r.contentHash,
            status: isStatus(word) ? word : "error",
            at,
          };
        }),
      );
      out.verdicts.push(...answer.results);
      for (const [word, n] of Object.entries(answer.counts)) {
        out.counts[word] = (out.counts[word] ?? 0) + n;
      }
    }
  }
  return out;
}

/** The record's doc; null when it could not be read this pass. */
async function fetchDoc<
  Ref extends PullRef,
  Doc extends { externalId: string; contentHash: string },
>(args: HolderArgs<Ref, Doc>, id: string, listed: Ref | undefined): Promise<Doc | null> {
  try {
    const ref = listed ?? (await args.connector.refOf?.(id)) ?? null;
    return ref && (await args.connector.fetch(ref));
  } catch (err) {
    try {
      await args.onFetchError?.(id, err);
    } catch {
      // The app's log line failing is not the record's failure.
    }
    return null;
  }
}
