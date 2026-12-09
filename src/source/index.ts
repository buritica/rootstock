/**
 * The source contract (target §4). A source is two halves:
 *
 * - the **connector**, generic: list what the source holds, fetch one record
 *   as text with a content hash;
 * - the **mapping**, the app's business logic: turn one record into write
 *   unit operations (and, for a content-bearing record, the body to chunk).
 *
 * `graphPullSource` joins them onto the pull runner (`runPull`): skip on an
 * unchanged hash, write through the write unit, chunk in the same
 * savepoint. `receivePush` and `reconcileListing` are the push door a holder
 * that reads a source the app cannot reach (a person's machine) uses. Both
 * doors share one listing-safety rule, `decideArchival`.
 */
import type { Sql, TxSql } from "../db/index.ts";
import { type Chunker, writeChunks } from "../graph/chunks.ts";
import { type GraphSpec, graphSpec, table } from "../graph/schema.ts";
import type { EntityKey, WriteOp, WriteUnit } from "../graph/write.ts";
import { sha256Hex } from "../hash/index.ts";
import type { PullListing, PullRef, PullSource } from "../runner/index.ts";

/** One record as a connector delivers it: text plus the hash of exactly that text. */
export interface SourceRecord {
  readonly nativeId: string;
  readonly contentHash: string;
  readonly title: string;
  readonly body: string;
  readonly url: string | null;
  /** The source's own last-modified, ISO-8601, when it reports one. */
  readonly updatedAt: string | null;
  /** Structured fields the mapping may read (owner, labels). Never text to search. */
  readonly meta: Readonly<Record<string, unknown>>;
}

export interface ConnectorRef extends PullRef {
  /** The cursor once a batch ending in this ref commits (see `PullSource.cursorOf`). */
  readonly cursor: unknown;
}

export interface Connector {
  /** The surface every record of this connector carries. */
  readonly surface: string;
  readonly capabilities: {
    /** `list` honours a stored cursor and returns only what changed. */
    readonly incremental: boolean;
    /** A listing from no cursor is the whole source, so absence means removal. */
    readonly completeListing: boolean;
  };
  list(cursor: unknown): Promise<PullListing<ConnectorRef>>;
  fetch: (ref: ConnectorRef) => Promise<SourceRecord>;
}

export interface Mapped {
  readonly ops: readonly WriteOp[];
  /** The content-bearing entity whose body is chunked, when there is one. */
  readonly chunk?: { readonly entity: EntityKey; readonly body: string };
}

/** The app's half: what one record becomes. Pure; no I/O. */
export type Mapping = (record: SourceRecord) => Mapped;

export interface GraphSourceOptions {
  readonly spec: GraphSpec;
  readonly unit: WriteUnit;
  readonly connector: Connector;
  readonly mapping: Mapping;
  /** The runs job (and lock and cursor name). */
  readonly job: string;
  /** Who the write unit records as the writer. */
  readonly actor: string;
  readonly chunker: Chunker;
  /** The autocommit client the stored-hash read uses (outside any transaction). */
  readonly sql: Sql;
}

type Doc = SourceRecord & { externalId: string };

/**
 * The hash a holder or connector computes over a record body: sha256 of the
 * UTF-8 text, lowercase hex.
 */
export function contentHashOf(body: string): string {
  return sha256Hex(body);
}

/** A connector plus a mapping as the pull runner's source. */
export function graphPullSource(o: GraphSourceOptions): PullSource<ConnectorRef, Doc, unknown> {
  const spec = graphSpec(o.spec);
  return {
    job: o.job,
    cursorOf: (ref) => ref.cursor,
    list: (cursor) => o.connector.list(cursor ?? null),
    fetch: async (ref) => {
      const record = await o.connector.fetch(ref);
      return { ...record, externalId: record.nativeId };
    },
    existing: (ids) => storedHashes(o.sql, spec, o.connector.surface, ids),
    async load(_native, doc, _ctx, tx) {
      await loadRecord(tx, o, doc);
    },
  };
}

async function loadRecord(
  tx: TxSql,
  o: Omit<GraphSourceOptions, "connector" | "job" | "sql">,
  record: SourceRecord,
): Promise<void> {
  if (contentHashOf(record.body) !== record.contentHash) {
    throw new Error(`record ${record.nativeId}: content hash does not match its body`);
  }
  const mapped = o.mapping(record);
  const results = await o.unit.apply(tx, o.actor, mapped.ops);
  if (mapped.chunk) {
    const ent = mapped.chunk.entity;
    const hit = mapped.ops.findIndex(
      (op) => op.op === "upsertEntity" && op.kind === ent.kind && op.slug === ent.slug,
    );
    const id = hit >= 0 ? results[hit]?.id : null;
    if (!id) throw new Error(`mapping chunks ${ent.kind}/${ent.slug}, which its ops do not upsert`);
    await writeChunks(tx, o.spec, id, mapped.chunk.body, o.chunker);
  }
}

async function storedHashes(
  sql: Sql,
  spec: GraphSpec,
  surface: string,
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const rows = await sql.unsafe<{ native_id: string; content_hash: string | null }>(
    `SELECT native_id, content_hash FROM ${table(spec, "surface_refs")}
      WHERE surface = $1 AND archived_at IS NULL AND missing_since IS NULL
        AND native_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
    [surface, JSON.stringify(ids)],
  );
  return new Map(rows.map((r) => [r.native_id, r.content_hash]));
}

// ---------------------------------------------------------------------------
// Listing safety: one rule for both doors.
// ---------------------------------------------------------------------------

export interface ArchivalPolicy {
  /** Absent for this long before archive; 0 archives at once. */
  readonly graceMs: number;
  /** The proportional brake: true refuses (pass `proportionalBrake(...).judge(...).wouldRefuse`). */
  readonly wouldRefuse: (a: { planned: number; held: number }) => boolean;
}

export interface HeldRef {
  readonly nativeId: string;
  readonly missingSince: string | null;
}

export type ArchivalDecision =
  | {
      readonly kind: "refused";
      readonly reason: "incomplete" | "empty" | "brake";
      readonly planned: number;
      readonly held: number;
    }
  | {
      readonly kind: "apply";
      readonly park: readonly string[];
      readonly unpark: readonly string[];
      readonly archive: readonly string[];
    };

/**
 * What a listing may remove. A listing that is not complete removes
 * nothing; an empty one is refused unless declared empty; a pass that would
 * archive more than the brake allows is refused whole, never narrowed. A
 * record absent for less than `graceMs` is parked (it may come back under
 * the same id), and unparked when listed again. Pure.
 */
export function decideArchival(
  held: readonly HeldRef[],
  listed: ReadonlySet<string>,
  a: {
    readonly complete: boolean;
    readonly declaredEmpty: boolean;
    readonly nowMs: number;
    readonly policy: ArchivalPolicy;
  },
): ArchivalDecision {
  const absent = held.filter((h) => !listed.has(h.nativeId));
  if (!a.complete)
    return { kind: "refused", reason: "incomplete", planned: absent.length, held: held.length };
  if (listed.size === 0 && held.length > 0 && !a.declaredEmpty) {
    return { kind: "refused", reason: "empty", planned: absent.length, held: held.length };
  }
  const park: string[] = [];
  const unpark: string[] = [];
  const archive: string[] = [];
  for (const h of held) {
    if (listed.has(h.nativeId)) {
      if (h.missingSince !== null) unpark.push(h.nativeId);
    } else if (a.policy.graceMs === 0) {
      archive.push(h.nativeId);
    } else if (h.missingSince === null) {
      park.push(h.nativeId);
    } else if (a.nowMs - Date.parse(h.missingSince) >= a.policy.graceMs) {
      archive.push(h.nativeId);
    }
  }
  if (archive.length > 0 && a.policy.wouldRefuse({ planned: archive.length, held: held.length })) {
    return { kind: "refused", reason: "brake", planned: archive.length, held: held.length };
  }
  return { kind: "apply", park, unpark, archive };
}

export interface ReconcileCounts {
  readonly archived: number;
  readonly parked: number;
  readonly unparked: number;
}

/**
 * Applies `decideArchival` to one surface inside `tx`: parks and unparks
 * refs, archives absent refs and the entities they alone held. Returns the
 * decision's refusal instead of acting on one.
 */
export async function reconcileListing(
  tx: TxSql,
  o: {
    readonly spec: GraphSpec;
    readonly unit: WriteUnit;
    readonly actor: string;
    readonly surface: string;
    readonly listed: ReadonlySet<string>;
    readonly complete: boolean;
    readonly declaredEmpty: boolean;
    readonly nowMs: number;
    readonly policy: ArchivalPolicy;
  },
): Promise<
  ReconcileCounts | { refused: "incomplete" | "empty" | "brake"; planned: number; held: number }
> {
  const spec = graphSpec(o.spec);
  const S = table(spec, "surface_refs");
  const E = table(spec, "entities");
  const held = await tx.unsafe<{ native_id: string; missing_since: string | null }>(
    `SELECT native_id, to_char(missing_since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS missing_since
       FROM ${S} WHERE surface = $1 AND archived_at IS NULL ORDER BY native_id`,
    [o.surface],
  );
  const decision = decideArchival(
    held.map((h) => ({ nativeId: h.native_id, missingSince: h.missing_since })),
    o.listed,
    o,
  );
  if (decision.kind === "refused")
    return { refused: decision.reason, planned: decision.planned, held: decision.held };
  const stamp = async (ids: readonly string[], value: "now()" | "NULL") => {
    if (ids.length === 0) return;
    await tx.unsafe(
      `UPDATE ${S} SET missing_since = ${value}
        WHERE surface = $1 AND archived_at IS NULL AND native_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
      [o.surface, JSON.stringify(ids)],
    );
  };
  await stamp(decision.park, "now()");
  await stamp(decision.unpark, "NULL");
  for (const nativeId of decision.archive) {
    const [ref] = await tx.unsafe<{ kind: string; slug: string; others: number }>(
      `SELECT e.kind, e.slug,
              (SELECT count(*) FROM ${S} o WHERE o.entity_id = r.entity_id AND o.archived_at IS NULL AND o.id <> r.id)::int AS others
         FROM ${S} r JOIN ${E} e ON e.id = r.entity_id
        WHERE r.surface = $1 AND r.native_id = $2 AND r.archived_at IS NULL`,
      [o.surface, nativeId],
    );
    const ops: WriteOp[] = [
      { op: "archiveRef", surface: o.surface, nativeId, reason: "absent from the listing" },
    ];
    if (ref && ref.others === 0)
      ops.push({
        op: "archiveEntity",
        kind: ref.kind,
        slug: ref.slug,
        reason: "its only source dropped it",
      });
    await o.unit.apply(tx, o.actor, ops);
  }
  return {
    archived: decision.archive.length,
    parked: decision.park.length,
    unparked: decision.unpark.length,
  };
}

// ---------------------------------------------------------------------------
// The push door: a holder sends records, then its complete listing.
// ---------------------------------------------------------------------------

export interface PushRecord {
  readonly id: string;
  /** sha256 of `body`, computed by the holder; a mismatch is that record's error. */
  readonly contentHash: string;
  readonly updatedAt: string;
  readonly body: string;
  readonly title?: string;
  readonly url?: string | null;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export type PushStatus = "indexed" | "unchanged" | "skipped" | "error";

export interface PushResult {
  readonly id: string;
  readonly status: PushStatus;
  readonly reason?: string;
}

export interface PushDoor {
  readonly spec: GraphSpec;
  readonly unit: WriteUnit;
  readonly surface: string;
  readonly mapping: Mapping;
  readonly actor: string;
  readonly chunker: Chunker;
  /** Most records in one push. */
  readonly maxRecords: number;
}

/**
 * Receives one push: each record in its own savepoint, so one bad record is
 * that record's `error` and never the batch's. `begin` opens the
 * transaction (a transactor's `begin`).
 */
export async function receivePush(
  begin: <T>(fn: (tx: TxSql) => Promise<T>) => Promise<T>,
  door: PushDoor,
  records: readonly PushRecord[],
): Promise<{ results: PushResult[]; counts: Record<PushStatus, number> }> {
  if (records.length > door.maxRecords) {
    throw new Error(`push: ${records.length} records, at most ${door.maxRecords} per push`);
  }
  const results: PushResult[] = [];
  await begin(async (tx) => {
    const stored = await storedHashesTx(
      tx,
      door.spec,
      door.surface,
      records.map((r) => r.id),
    );
    for (const r of records) {
      if (contentHashOf(r.body) !== r.contentHash) {
        results.push({ id: r.id, status: "error", reason: "contentHash does not match body" });
        continue;
      }
      if (stored.get(r.id) === r.contentHash) {
        results.push({ id: r.id, status: "unchanged" });
        continue;
      }
      const record: SourceRecord = {
        nativeId: r.id,
        contentHash: r.contentHash,
        title: r.title ?? r.id,
        body: r.body,
        url: r.url ?? null,
        updatedAt: r.updatedAt,
        meta: r.meta ?? {},
      };
      try {
        await tx.savepoint((sp) => loadRecord(sp, door, record));
        results.push({ id: r.id, status: "indexed" });
      } catch (err) {
        results.push({
          id: r.id,
          status: "error",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });
  const counts: Record<PushStatus, number> = { indexed: 0, unchanged: 0, skipped: 0, error: 0 };
  for (const r of results) counts[r.status] += 1;
  return { results, counts };
}

async function storedHashesTx(tx: TxSql, spec: GraphSpec, surface: string, ids: readonly string[]) {
  return storedHashes(tx, spec, surface, ids);
}

export interface ManifestEntry {
  readonly id: string;
  readonly contentHash: string;
}

/**
 * Receives a holder's complete listing: reconciles the surface by it and
 * answers the ids whose content the app does not hold at that hash
 * (`stale`), so a holder with no state of its own pushes only those.
 */
export async function receiveManifest(
  tx: TxSql,
  door: PushDoor & {
    readonly policy: ArchivalPolicy;
    readonly nowMs: number;
    readonly maxStale: number;
  },
  manifest: { readonly entries: readonly ManifestEntry[]; readonly emptied?: boolean },
): Promise<{
  reconciled: ReconcileCounts | { refused: string; planned: number; held: number };
  stale: string[];
  staleTruncated: boolean;
}> {
  const reconciled = await reconcileListing(tx, {
    ...door,
    listed: new Set(manifest.entries.map((e) => e.id)),
    complete: true,
    declaredEmpty: manifest.emptied === true,
  });
  const stored = await storedHashesTx(
    tx,
    door.spec,
    door.surface,
    manifest.entries.map((e) => e.id),
  );
  const stale = manifest.entries.filter((e) => stored.get(e.id) !== e.contentHash).map((e) => e.id);
  return {
    reconciled,
    stale: stale.slice(0, door.maxStale),
    staleTruncated: stale.length > door.maxStale,
  };
}
