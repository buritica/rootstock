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
 * doors share one listing-safety rule, `decideArchival`; `runConnector`
 * (host.ts) runs a connector into a loader with that rule built in.
 */
import { connectionLost, pgCode, type Sql, type Transactor, type TxSql } from "../db/index.ts";
import type { Chunker } from "../graph/chunkers.ts";
import { type ChunkExtras, writeChunks } from "../graph/chunks.ts";
import { type GraphSpec, graphSpec, table } from "../graph/schema.ts";
import { iso } from "../graph/sql.ts";
import {
  type EntityKey,
  WriteContentionError,
  type WriteOp,
  WriteRefusedError,
  type WriteUnit,
} from "../graph/write.ts";
import type { PullSource } from "../runner/index.ts";
import {
  type ArchivalDecision,
  type ArchivalPolicy,
  decideArchival,
  type ReconcileCounts,
} from "./archival.ts";
import {
  type ApplyDecision,
  type Connector,
  type ConnectorRef,
  fieldsV1,
  type HashRule,
  type Loader,
  type SourceDoc,
} from "./connector.ts";
import { contentHashOf, type SourceRecord } from "./record.ts";

export {
  type ArchivalDecision,
  type ArchivalPolicy,
  decideArchival,
  type HeldRef,
  type ReconcileCounts,
} from "./archival.ts";
export {
  type ApplyDecision,
  type BatchHandle,
  bodySha256V1,
  type Connector,
  type ConnectorListing,
  type ConnectorRef,
  decideListing,
  FAILURE_KINDS,
  type FailureKind,
  fieldsV1,
  type HashRule,
  type ListingDecision,
  type ListingPolicy,
  type ListMode,
  type Loader,
  type LoaderBase,
  type LoaderRun,
  type LoaderSession,
  type OutageBreaker,
  type OutageBreakerOptions,
  type OutageState,
  type OwnLoader,
  type OwnLoaderSession,
  opaque,
  outageBreaker,
  type RefusalReason,
  type SourceDoc,
  type WeightedHeld,
} from "./connector.ts";
export {
  type ConnectorPlan,
  type ConnectorReport,
  type ConnectorRunArgs,
  ListingRefusedError,
  OutageStoppedError,
  planConnector,
  runConnector,
} from "./host.ts";
export {
  type IngestConnector,
  type IngestRefsArgs,
  type IngestRefsByDoc,
  type IngestRefsByRef,
  type IngestReport,
  ingestRefs,
  type Verdict,
  type VerdictStatus,
} from "./ingest.ts";
export { contentHashOf, type HashedFields, type SourceRecord } from "./record.ts";

export interface Mapped {
  readonly ops: readonly WriteOp[];
  /**
   * The content-bearing entity whose body is chunked, when there is one,
   * with where spans of the body sit in the source (`segments`) and the
   * body's language (`lang`, spec `chunks.language`), when the record says.
   */
  readonly chunk?: { readonly entity: EntityKey; readonly body: string } & ChunkExtras;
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

/** What the last listing of a run saw, for `reconcileListing`. */
export interface ListingSeen {
  readonly listed: ReadonlySet<string>;
  /**
   * True only when the listing said it is complete (`ConnectorListing.complete`)
   * and the run was no backfill: then absence means removal.
   */
  readonly complete: boolean;
}

export interface GraphPullSource extends PullSource<ConnectorRef, SourceDoc, unknown> {
  /** The ids the run's listing showed and whether absence from it means removal. */
  listingSeen(ctx: { readonly backfill: boolean }): ListingSeen;
}

/**
 * A connector plus a mapping as the pull runner's source, for a caller that
 * runs `runPull` itself. With `runConnector` instead, the app passes the
 * connector's `hashRule` to `graphLoader` (the host refuses a loader whose
 * rule differs) and gets the same writes with listing safety built in.
 */
export function graphPullSource(o: GraphSourceOptions): GraphPullSource {
  const loader = graphLoader({
    ...o,
    surface: o.connector.surface,
    hashRule: o.connector.hashRule,
  });
  const session = loader.open({
    job: o.job,
    runId: "",
    mode: "",
    listMode: "incremental",
    listing: null,
  });
  let seen: { present: ReadonlySet<string>; complete: boolean } | null = null;
  return {
    job: o.job,
    cursorOf: (ref) => o.connector.cursorOf(ref),
    async list(cursor) {
      seen = null;
      const listing = await o.connector.list(cursor, "incremental");
      // Present is the refs' ids plus `listing.present` (ids not in refs).
      const present = new Set(listing.refs.map((r) => r.externalId));
      for (const id of listing.present ?? []) present.add(id);
      const caps = o.connector.capabilities;
      seen = {
        present,
        // As before the host: a listing from a cursor of an incremental
        // connector, or one that can never be complete, is not complete.
        complete:
          listing.complete === true &&
          caps.canBeComplete &&
          (cursor === null || cursor === undefined || !caps.incremental),
      };
      return listing;
    },
    // Public: a caller running runPull itself reads it (nothing in rootstock does).
    listingSeen(ctx) {
      if (!seen) return { listed: new Set(), complete: false };
      return { listed: seen.present, complete: seen.complete && !ctx.backfill };
    },
    fetch: (ref) => o.connector.fetch(ref),
    existing: (ids) => session.existing(ids),
    load: (native, doc, ctx, sql) => session.load(doc, ctx, { sql, native }),
  };
}

export interface GraphLoaderOptions {
  readonly spec: GraphSpec;
  readonly unit: WriteUnit;
  readonly mapping: Mapping;
  /**
   * The refs' surface. `held` answers every live ref of it, so give each
   * instance (each job) its own, such as `notion:<data source>`: two
   * instances on one surface read each other's records as absent.
   */
  readonly surface: string;
  /** Who the write unit records as the writer. */
  readonly actor: string;
  readonly chunker: Chunker;
  /** The autocommit client the stored-hash and held reads use. */
  readonly sql: Sql;
  /**
   * Opens listing safety's write transaction. Absent: the loader has no
   * `applyArchival`, so the host refuses a listing policy up front.
   */
  readonly tx?: Pick<Transactor, "begin">;
  /**
   * The rule each doc's hash is checked by before it is written, and the
   * loader's `hashRule` (the host refuses a connector with another). Default
   * `fieldsV1`; pass the connector's own.
   */
  readonly hashRule?: HashRule;
}

/**
 * rootstock's target-table loader: a `SourceDoc` through the app's mapping
 * into the write unit, chunked in the same savepoint; `held` and
 * `applyArchival` (only with `tx`) read and write the surface's refs.
 *
 * It reads and writes by native id while the runner and listing safety key
 * on external ids, so a doc's `externalId` must equal its `nativeId`; a doc
 * whose two differ is refused (its load throws, which quarantines it).
 */
export function graphLoader(o: GraphLoaderOptions): Loader<SourceDoc> {
  const spec = graphSpec(o.spec);
  const rule = o.hashRule ?? fieldsV1;
  const tx = o.tx;
  return {
    surface: o.surface,
    commit: "batch",
    hashRule: rule,
    open: () => ({
      existing: (ids) => storedHashes(o.sql, spec, o.surface, ids),
      async load(doc, _ctx, h) {
        if (doc.externalId !== doc.nativeId) {
          throw new Error(
            `record ${doc.nativeId}: externalId ${doc.externalId} differs from nativeId; graphLoader needs them equal`,
          );
        }
        if (rule.verify !== undefined && !rule.verify(doc)) {
          throw new Error(
            `record ${doc.nativeId}: content hash does not match the record (${rule.name})`,
          );
        }
        await loadRecord(h.sql, o, doc);
      },
    }),
    async held() {
      return heldRefs(o.sql, spec, o.surface);
    },
    ...(tx === undefined
      ? {}
      : {
          async applyArchival(d: ApplyDecision, ctx: { ensureExclusive(): Promise<void> }) {
            return tx.begin(async (t: TxSql) => {
              const counts = await applyDecision(
                t,
                { ...o, spec },
                { kind: "apply", park: d.park, unpark: d.unpark, archive: d.archive },
                d.gone,
              );
              await ctx.ensureExclusive();
              return counts;
            });
          },
        }),
  };
}

async function loadRecord(
  tx: TxSql,
  o: Pick<GraphLoaderOptions, "spec" | "unit" | "mapping" | "actor" | "chunker" | "surface">,
  record: SourceRecord,
): Promise<void> {
  const mapped = o.mapping(record);
  const owns = mapped.ops.some(
    (op) =>
      op.op === "addRef" &&
      op.surface === o.surface &&
      op.nativeId === record.nativeId &&
      op.contentHash === record.contentHash,
  );
  if (!owns) {
    throw new Error(
      `record ${record.nativeId}: the mapping writes no ${o.surface} ref with its id and content hash`,
    );
  }
  const results = await o.unit.apply(tx, o.actor, mapped.ops);
  await retireRepointed(tx, o, results);
  if (mapped.chunk) {
    const ent = mapped.chunk.entity;
    const hit = mapped.ops.findIndex(
      (op) => op.op === "upsertEntity" && op.kind === ent.kind && op.slug === ent.slug,
    );
    const id = hit >= 0 ? results[hit]?.id : null;
    if (!id) throw new Error(`mapping chunks ${ent.kind}/${ent.slug}, which its ops do not upsert`);
    const { entity: _entity, body, ...extras } = mapped.chunk;
    await writeChunks(tx, o.spec, id, body, o.chunker, extras);
  }
}

/**
 * A ref the mapping moved to another entity leaves the old one behind; retire
 * it once no ref points at it (`unlessActiveRefs`, checked under its lock),
 * unless the same call upserts it, so a renamed record never stays
 * searchable twice. A second
 * write-unit call: two renames crossing in opposite directions can contend,
 * which answers `retry`, never a wrong write.
 */
async function retireRepointed(
  tx: TxSql,
  o: Pick<GraphSourceOptions, "spec" | "unit" | "actor">,
  results: readonly {
    readonly op: string;
    readonly id: string | null;
    readonly repointedFrom?: string;
  }[],
): Promise<void> {
  // An entity this same call upserts is one the mapping still wants.
  const kept = new Set(
    results.flatMap((r) =>
      r.id && (r.op === "upsertEntity" || r.op === "updateEntity" || r.op === "unarchiveEntity")
        ? [r.id]
        : [],
    ),
  );
  const ids = [
    ...new Set(
      results.flatMap((r) =>
        r.repointedFrom && !kept.has(r.repointedFrom) ? [r.repointedFrom] : [],
      ),
    ),
  ];
  if (ids.length === 0) return;
  const rows = await tx.unsafe<{ id: string; kind: string; slug: string }>(
    `SELECT id, kind, slug FROM ${table(o.spec, "entities")}
      WHERE archived_at IS NULL AND id IN (SELECT (jsonb_array_elements_text($1::text::jsonb))::uuid)
      ORDER BY id`,
    [JSON.stringify(ids)],
  );
  if (rows.length === 0) return;
  await o.unit.apply(
    tx,
    o.actor,
    rows.map((r) => ({
      op: "archiveEntity" as const,
      kind: r.kind,
      slug: r.slug,
      id: r.id,
      unlessActiveRefs: true,
      reason: "its ref moved to another entity",
    })),
  );
}

async function storedHashes(
  sql: Sql,
  spec: GraphSpec,
  surface: string,
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const rows = await sql.unsafe<{ native_id: string; content_hash: string | null }>(
    `SELECT r.native_id, r.content_hash FROM ${table(spec, "surface_refs")} r
       JOIN ${table(spec, "entities")} e ON e.id = r.entity_id AND e.archived_at IS NULL
      WHERE r.surface = $1 AND r.archived_at IS NULL AND r.missing_since IS NULL
        AND r.native_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
    [surface, JSON.stringify(ids)],
  );
  return new Map(rows.map((r) => [r.native_id, r.content_hash]));
}

// ---------------------------------------------------------------------------
// Listing safety: one rule for both doors.
// ---------------------------------------------------------------------------

/** A reconcile pass: what it applied, or why it refused the whole pass. */
export type ReconcileOutcome =
  ReconcileCounts | { refused: "incomplete" | "empty" | "brake"; planned: number; held: number };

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
): Promise<ReconcileOutcome> {
  const spec = graphSpec(o.spec);
  const decision = decideArchival(await heldRefs(tx, spec, o.surface), o.listed, o);
  if (decision.kind === "refused")
    return { refused: decision.reason, planned: decision.planned, held: decision.held };
  return applyDecision(tx, { ...o, spec }, decision);
}

/** The surface's live refs, by native id. */
async function heldRefs(
  sql: Sql,
  spec: GraphSpec,
  surface: string,
): Promise<{ nativeId: string; missingSince: string | null }[]> {
  const rows = await sql.unsafe<{ native_id: string; missing_since: string | null }>(
    `SELECT native_id, ${iso("missing_since")} AS missing_since
       FROM ${table(spec, "surface_refs")} WHERE surface = $1 AND archived_at IS NULL ORDER BY native_id`,
    [surface],
  );
  return rows.map((h) => ({ nativeId: h.native_id, missingSince: h.missing_since }));
}

/**
 * Writes an apply decision: park, unpark, then archive refs and the entities
 * they alone held. `gone`: held ids the source reported gone, archived too
 * with their own reason.
 */
async function applyDecision(
  tx: TxSql,
  o: {
    readonly spec: GraphSpec;
    readonly unit: WriteUnit;
    readonly actor: string;
    readonly surface: string;
  },
  decision: Extract<ArchivalDecision, { kind: "apply" }>,
  gone: readonly string[] = [],
): Promise<ReconcileCounts> {
  const S = table(o.spec, "surface_refs");
  const E = table(o.spec, "entities");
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
  const goneSet = new Set(gone);
  const archive = [...new Set([...decision.archive, ...gone])];
  if (archive.length > 0) {
    // One read, one write-unit call for the whole pass. Whether the ref was
    // the entity's only one is decided by the unit under the entity's lock
    // (`unlessActiveRefs`), after this call's own ref archives; the id keeps
    // the archive off a different row that has since taken the slug.
    const refs = await tx.unsafe<{ native_id: string; id: string; kind: string; slug: string }>(
      `SELECT r.native_id, e.id, e.kind, e.slug
         FROM ${S} r JOIN ${E} e ON e.id = r.entity_id
        WHERE r.surface = $1 AND r.archived_at IS NULL
          AND r.native_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
        ORDER BY r.native_id`,
      [o.surface, JSON.stringify(archive)],
    );
    const ops: WriteOp[] = refs.map((ref) => ({
      op: "archiveRef",
      surface: o.surface,
      nativeId: ref.native_id,
      reason: goneSet.has(ref.native_id)
        ? "the source reported it gone"
        : "absent from the listing",
    }));
    // After every ref of the pass is archived, so an entity with two dropped
    // refs is seen with neither.
    const entities = new Set<string>();
    for (const ref of refs) {
      if (entities.has(ref.id)) continue;
      entities.add(ref.id);
      ops.push({
        op: "archiveEntity",
        kind: ref.kind,
        slug: ref.slug,
        id: ref.id,
        unlessActiveRefs: true,
        reason: "its only source dropped it",
      });
    }
    await o.unit.apply(tx, o.actor, ops);
  }
  return {
    archived: archive.length,
    parked: decision.park.length,
    unparked: decision.unpark.length,
  };
}

// ---------------------------------------------------------------------------
// The push door: a holder sends records, then its complete listing.
// ---------------------------------------------------------------------------

export interface PushRecord {
  readonly id: string;
  /** `contentHashOf` over the record's fields as sent; a mismatch is that record's error. */
  readonly contentHash: string;
  readonly updatedAt: string;
  readonly body: string;
  readonly title?: string;
  readonly url?: string | null;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * `retry`: the record lost a lock race (write contention); push it again.
 * `error`: the record itself is bad (malformed, refused, mapping threw).
 */
export type PushStatus = "indexed" | "unchanged" | "retry" | "error";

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
  /** Longest record id and body accepted, in characters. */
  readonly maxIdChars: number;
  readonly maxBodyChars: number;
  /**
   * Hears every record that answered `retry` or `error`, with the cause, so
   * the app can log it: the holder gets only a short reason.
   */
  readonly onRecordError?: (id: string, status: "retry" | "error", error: unknown) => void;
}

function positiveInts(where: string, limits: Readonly<Record<string, number>>): void {
  for (const [k, v] of Object.entries(limits)) {
    if (!Number.isInteger(v) || v < 1)
      throw new Error(`${where}: ${k} must be a positive integer, got ${v}`);
  }
}

/** SQLSTATEs a later attempt can outlive: serialization, deadlock, lock and resource waits, a timeout. */
const RETRY = new Set([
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
/**
 * SQLSTATE classes that are the deployment's fault, not the record's, and
 * hit every record alike: a dead transaction (25), a schema or privilege the
 * code does not match (42, 3F, 28), a feature the database lacks (0A).
 */
const PUSH_WIDE = new Set(["25", "42", "3F", "28", "0A"]);

/**
 * What a failed record's write means for the holder. `fatal`: the push
 * itself cannot go on (a lost connection, a dead transaction, a database
 * the code does not match), so `receivePush` rethrows and the holder sees
 * the whole push fail, never a corpus of records called bad. `retry`: lock
 * contention or a transient wait; send it again. `error`: the record's own
 * fault (refused, broken, its mapping threw, the database rejects its
 * values). The reason is short and never carries database text.
 */
function verdictOf(err: unknown): { status: "retry" | "error" | "fatal"; reason: string } {
  if (err instanceof WriteContentionError) return { status: "retry", reason: "write contention" };
  if (err instanceof WriteRefusedError) return { status: "error", reason: err.message };
  if (connectionLost(err)) return { status: "fatal", reason: "lost the database connection" };
  const code = pgCode(err);
  if (code !== undefined) {
    if (RETRY.has(code)) return { status: "retry", reason: `database error (SQLSTATE ${code})` };
    if (PUSH_WIDE.has(code.slice(0, 2)))
      return { status: "fatal", reason: `database error (SQLSTATE ${code})` };
    return { status: "error", reason: `the database refused the record (SQLSTATE ${code})` };
  }
  return { status: "error", reason: "the record could not be mapped or written" };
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
  positiveInts("push", {
    maxRecords: door.maxRecords,
    maxIdChars: door.maxIdChars,
    maxBodyChars: door.maxBodyChars,
  });
  if (records.length > door.maxRecords) {
    throw new Error(`push: ${records.length} records, at most ${door.maxRecords} per push`);
  }
  // Results keep the push's order, whatever stage answered each record.
  const results: PushResult[] = new Array(records.length);
  const seen = new Set<string>();
  const valid: { at: number; r: PushRecord }[] = [];
  records.forEach((r, at) => {
    const bad = malformed(r, door);
    if (bad)
      results[at] = { id: typeof r?.id === "string" ? r.id : "", status: "error", reason: bad };
    else if (seen.has(r.id))
      results[at] = { id: r.id, status: "error", reason: "duplicate id in push" };
    else {
      seen.add(r.id);
      valid.push({ at, r });
    }
  });
  await begin(async (tx) => {
    const stored = await storedHashes(
      tx,
      door.spec,
      door.surface,
      valid.map((v) => v.r.id),
    );
    for (const { at, r } of valid) {
      if (stored.get(r.id) === r.contentHash) {
        results[at] = { id: r.id, status: "unchanged" };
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
        // The hash was checked over the fields as pushed, before defaults.
        await tx.savepoint((sp) => loadRecord(sp, door, record));
        results[at] = { id: r.id, status: "indexed" };
      } catch (err) {
        const v = verdictOf(err);
        // The push cannot go on: fail it whole, so nothing reads as indexed.
        if (v.status === "fatal") throw err;
        results[at] = { id: r.id, status: v.status, reason: v.reason };
        door.onRecordError?.(r.id, v.status, err);
      }
    }
  });
  const counts: Record<PushStatus, number> = { indexed: 0, unchanged: 0, retry: 0, error: 0 };
  for (const r of results) counts[r.status] += 1;
  return { results, counts };
}

/** Why a pushed record is malformed, or null. Checked before any write. */
function malformed(r: PushRecord, door: PushDoor): string | null {
  if (typeof r !== "object" || r === null) return "not an object";
  if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > door.maxIdChars)
    return `id must be a string of 1..${door.maxIdChars} characters`;
  if (typeof r.body !== "string") return "body must be a string";
  if (r.body.length > door.maxBodyChars) return `body over ${door.maxBodyChars} characters`;
  if (r.title !== undefined && typeof r.title !== "string") return "title must be a string";
  if (r.url !== undefined && r.url !== null && typeof r.url !== "string")
    return "url must be a string or null";
  if (
    r.meta !== undefined &&
    (typeof r.meta !== "object" || r.meta === null || Array.isArray(r.meta))
  )
    return "meta must be an object";
  if (typeof r.updatedAt !== "string" || Number.isNaN(Date.parse(r.updatedAt)))
    return "updatedAt must be an ISO-8601 time";
  if (contentHashOf(r) !== r.contentHash) return "contentHash does not match the record";
  return null;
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
    /** Most entries one manifest may carry; a larger one is refused whole (page it as pushes, not manifests). */
    readonly maxEntries: number;
    readonly maxStale: number;
  },
  manifest: { readonly entries: readonly ManifestEntry[]; readonly emptied?: boolean },
): Promise<{
  reconciled: ReconcileOutcome;
  stale: string[];
  staleTruncated: boolean;
}> {
  if (!Number.isInteger(door.maxStale) || door.maxStale < 0) {
    throw new Error(`manifest: maxStale must be a non-negative integer, got ${door.maxStale}`);
  }
  positiveInts("manifest", { maxEntries: door.maxEntries, maxIdChars: door.maxIdChars });
  if (!Array.isArray(manifest.entries)) throw new Error("manifest: entries must be an array");
  if (manifest.entries.length > door.maxEntries) {
    throw new Error(
      `manifest: ${manifest.entries.length} entries, at most ${door.maxEntries}; a manifest is the whole surface, never a page`,
    );
  }
  // The manifest is the one input that archives: a malformed entry refuses
  // the whole manifest rather than read as "absent".
  for (const e of manifest.entries) {
    if (
      typeof e !== "object" ||
      e === null ||
      typeof e.id !== "string" ||
      e.id.length === 0 ||
      e.id.length > door.maxIdChars ||
      typeof e.contentHash !== "string"
    ) {
      throw new Error(
        "manifest: every entry needs a string id (within maxIdChars) and contentHash",
      );
    }
  }
  const reconciled = await reconcileListing(tx, {
    ...door,
    listed: new Set(manifest.entries.map((e) => e.id)),
    complete: true,
    declaredEmpty: manifest.emptied === true,
  });
  const stored = await storedHashes(
    tx,
    door.spec,
    door.surface,
    manifest.entries.map((e) => e.id),
  );
  const stale = [
    ...new Set(manifest.entries.filter((e) => stored.get(e.id) !== e.contentHash).map((e) => e.id)),
  ];
  return {
    reconciled,
    stale: stale.slice(0, door.maxStale),
    staleTruncated: stale.length > door.maxStale,
  };
}
