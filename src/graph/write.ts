/**
 * The write unit (target §3): the one way graph rows change. A call is one
 * list of operations applied in the caller's transaction:
 *
 *   check every op (vocabulary, shapes) before touching the database
 *   lock the call's whole key set, canonically sorted, with a bounded wait
 *   for each op in order: read the current row, compare, write only a change
 *   one audit row per change (when the audit sink is on)
 *
 * Two rules hold throughout:
 *
 *   1. The call declares its entire lock set before any op runs, and nothing
 *      inside an op locks. Every read an op makes therefore happens with every
 *      lock already held, so a create needs no ON CONFLICT and a compare is
 *      not a race. A check that reads beyond the rows it locks (an ancestry
 *      walk) needs a key that covers what it reads: see `EdgeRule.lockKey`.
 *   2. Audit actions are `<subject>.<verb>`, and audit rows are stamped with
 *      `clock_timestamp()`: `now()` is frozen for a transaction, so the rows
 *      one call writes would tie and lose their order.
 *
 * A call is not atomic on its own: an op that is refused or fails leaves the
 * ops before it written in the caller's transaction. Any throw from `apply`
 * obliges the caller to roll back the transaction, or the savepoint the call
 * ran in; an error caught and swallowed commits half a call.
 *
 * One call per transaction is the safe shape. A caller that makes several
 * calls in one transaction loses the ordering across them: it either takes the
 * whole key set first (`acquireLocks` with every call's `keysOf`) or treats
 * `WriteContentionError` as "retry the transaction". The call sets
 * `lock_timeout` for the transaction, replacing any value the caller set: a
 * later statement that waits on a lock is bounded too, unless the savepoint
 * the call ran in rolls back, which restores the earlier value.
 *
 * The protocol assumes READ COMMITTED: a writer that waited for a lock must
 * see what the holder committed, which needs a fresh snapshot per statement.
 * `apply` and `acquireLocks` refuse any other isolation level before waiting.
 *
 * Archive is the default for every row; a hard delete exists only as the
 * `delete` policy of `reconcileEdges`, for apps whose edge lifecycle is delete.
 */
import { pgCode, type Sql, type TxSql } from "../db/index.ts";
import { own } from "../internal/slice.ts";
import { type GraphSpec, graphSpec, table } from "./schema.ts";
import { iso, parseJson, stableJson } from "./sql.ts";

export interface EntityKey {
  readonly kind: string;
  readonly slug: string;
}

export interface RefKey {
  readonly surface: string;
  readonly nativeId: string;
}

/** A key in the advisory-lock space: `[namespace, name]`. */
export type LockKey = readonly [namespace: string, name: string];

/**
 * `merge` (default): a shallow merge in SQL, so keys the call does not name
 * survive. `replace`: the whole value is overwritten.
 */
export type AttrsMode = "merge" | "replace";

interface AttrsInput {
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly attrsMode?: AttrsMode;
  /**
   * Keys to delete from the stored attrs in the same statement, before the
   * merge (`attrs - unset || patch`), so a key named in both ends up set.
   * Refused with `replace`, which already drops every key not named.
   */
  readonly attrsUnset?: readonly string[];
}

interface EntityContent extends AttrsInput {
  /** undefined keeps the stored value; null clears it. */
  readonly description?: string | null;
  readonly body?: string | null;
  /**
   * Write and audit even when nothing changed: the caller asserts that it
   * looked, and the row's `updated_at` and an audit row record that. Without
   * it an unchanged op writes nothing.
   */
  readonly touch?: boolean;
}

export type CoreOp =
  | ({
      /** Create or update by `(kind, slug)`. */
      readonly op: "upsertEntity";
      readonly kind: string;
      readonly slug: string;
      readonly name: string;
    } & EntityContent)
  | ({
      /** Update an entity that must already be active; refused when it is not. */
      readonly op: "updateEntity";
      readonly kind: string;
      readonly slug: string;
      readonly name?: string;
    } & EntityContent)
  | {
      readonly op: "addRef";
      readonly entity: EntityKey;
      readonly surface: string;
      readonly nativeId: string;
      readonly url?: string | null;
      readonly contentHash?: string | null;
      readonly snapshotAsOf?: string | null;
      /**
       * Write and audit even when nothing changed, which moves `ingested_at`:
       * the caller asserts a fetch happened. Without it an unchanged ref keeps
       * its stamp.
       */
      readonly touch?: boolean;
    }
  | ({
      readonly op: "relate";
      readonly source: EntityKey;
      readonly target: EntityKey;
      readonly relType: string;
      /** undefined keeps the stored role; null clears it. */
      readonly role?: string | null;
      /** The ref that first asserted the edge; stamped on create only. */
      readonly sourceRef?: RefKey;
    } & AttrsInput)
  | {
      /**
       * Make `source`'s active edges of `relTypes` equal `desired`: missing
       * ones are related, the rest go by `policy`.
       */
      readonly op: "reconcileEdges";
      readonly source: EntityKey;
      readonly relTypes: readonly string[];
      readonly desired: readonly {
        readonly target: EntityKey;
        readonly relType: string;
        readonly role?: string | null;
      }[];
      readonly policy: "archive" | "delete";
      readonly sourceRef?: RefKey;
    }
  | {
      readonly op: "archiveEntity";
      readonly kind: string;
      readonly slug: string;
      readonly reason?: string;
      /**
       * Archive only if the active row is this one. Archiving frees the slug,
       * so a caller working from an older read names the row it saw: a
       * different row now active under the slug is left alone (unchanged).
       */
      readonly id?: string;
      /**
       * Leave the entity alone (unchanged) while any active ref still points
       * at it. Read under the entity's lock, which every `addRef` to it takes.
       */
      readonly unlessActiveRefs?: boolean;
    }
  | {
      /**
       * Clear `archived_at` on one archived row, named by id: archiving frees
       * the slug, so `(kind, slug)` alone does not name a row. The key rides
       * along for the lock and is verified against the row.
       */
      readonly op: "unarchiveEntity";
      readonly kind: string;
      readonly slug: string;
      readonly id: string;
    }
  | {
      readonly op: "archiveEdge";
      readonly source: EntityKey;
      readonly target: EntityKey;
      readonly relType: string;
      readonly reason?: string;
    }
  | {
      readonly op: "archiveRef";
      readonly surface: string;
      readonly nativeId: string;
      readonly reason?: string;
    }
  | {
      readonly op: "propose";
      readonly type: string;
      readonly summary: string;
      readonly evidence: string;
      readonly candidates: readonly EntityKey[];
    };

/** An app's own op, registered under `WriteUnitOptions.extensions`. */
export interface ExtensionCall {
  readonly op: "extension";
  readonly name: string;
  readonly input: unknown;
}

export type WriteOp = CoreOp | ExtensionCall;

export type Change =
  | "created"
  | "updated"
  /** Nothing changed, and the op asked for the write anyway (`touch`). */
  | "touched"
  | "unchanged"
  | "archived"
  | "unarchived"
  /** An extension ran; what it did is its `value`. */
  | "applied"
  | "deleted";

export interface OpResult {
  readonly op: WriteOp["op"];
  /**
   * The row the op read or wrote; null when an archive found nothing active,
   * and for an extension, whose result is `value`.
   */
  readonly id: string | null;
  readonly change: Change;
  /** reconcileEdges only: what happened to each edge it touched. */
  readonly edges?: readonly { readonly id: string; readonly change: Change }[];
  /**
   * addRef only: the entity the ref pointed at before this call moved it.
   * That entity stays active; the caller decides whether it should (an
   * `archiveEntity` with `unlessActiveRefs` in a later call retires it once
   * nothing points at it).
   */
  readonly repointedFrom?: string;
  /** extension only: what the extension returned. */
  readonly value?: unknown;
}

/** An active entity, as a rule or an extension sees it. */
export interface EntityRow {
  readonly id: string;
  readonly kind: string;
  readonly slug: string;
}

export interface AuditRow {
  readonly action: string;
  /** The entity the row belongs to; null where there is none. */
  readonly entityId: string | null;
  readonly entityKind?: string | null;
  readonly slug?: string | null;
  readonly undo?: unknown;
  readonly summary?: string | null;
}

/**
 * A rule every write of one edge type passes before the edge lands. It runs
 * with both endpoints locked. A rule that reads rows beyond the endpoints
 * names a `lockKey`, which every `relate` and `reconcileEdges` of that edge
 * type then takes, so the rule reads a graph no peer is adding to. An archive
 * does not take it: it only removes edges from what the rule reads.
 */
export interface EdgeRule {
  readonly lockKey?: LockKey;
  check(
    tx: Sql,
    edge: { readonly source: EntityRow; readonly target: EntityRow; readonly relType: string },
  ): Promise<void>;
}

/** What an extension op works with. Every lock of the call is held. */
export interface ExtensionContext {
  readonly tx: TxSql;
  readonly actor: string;
  /** One audit row, through the unit's sink (a no-op when the sink is off). */
  audit(row: AuditRow): Promise<void>;
  /** Many audit rows in one statement, in order. */
  audits(rows: readonly AuditRow[]): Promise<void>;
  entity(key: EntityKey): Promise<EntityRow | null>;
  /** The active entity, or a refusal that names `label`. */
  mustEntity(key: EntityKey, label: string): Promise<EntityRow>;
  /**
   * Runs a core op inside this one. Its keys must be among the keys the
   * extension declared; an op outside them is refused, because it would run
   * without its locks.
   */
  run(op: CoreOp): Promise<OpResult>;
}

/**
 * An app's own write, taking part in the same key set, transaction and audit
 * sink as the core ops. `keys` lists every key the op needs held, each a pair
 * of strings, and must answer the same for the same input. What `apply`
 * returns is the op's `value`; its `change` is always `applied`.
 */
// biome-ignore lint/suspicious/noExplicitAny: an extension narrows its own input
export interface Extension<I = any, R = unknown> {
  keys(input: I): readonly LockKey[];
  /** Refuse a malformed input before anything is locked. */
  check?(input: I): void;
  apply(ctx: ExtensionContext, input: I): Promise<R>;
}

export interface WriteUnitOptions {
  /** Write one audit row per change. */
  readonly audit: boolean;
  /** Bound on each lock wait; a refusal is `WriteContentionError`. */
  readonly lockTimeoutMs: number;
  /** Rules by edge type. See `acyclicRule`. */
  readonly edgeRules?: Readonly<Record<string, EdgeRule>>;
  /** The app's own ops by name. */
  readonly extensions?: Readonly<Record<string, Extension>>;
  /**
   * Stores a reverse patch in the audit row instead of the prior body: the
   * function returns text that, applied to `next`, reconstructs `prior`.
   * Without it a changed body's audit row carries the whole prior body.
   * `label` is `kind/slug`; a null body is passed as "", and a null prior
   * body is always recorded as such beside the patch.
   */
  readonly bodyPatch?: (label: string, prior: string, next: string) => string;
  /**
   * How the app names an op in refusals about a row (its own method names).
   * Vocabulary refusals and edge rules name the term, not the op.
   */
  readonly labels?: Readonly<Partial<Record<CoreOp["op"], string>>>;
}

export interface WriteUnit {
  /** Applies `ops` inside `tx`, which the caller opened (one call per transaction). */
  apply(tx: TxSql, actor: string, ops: readonly WriteOp[]): Promise<OpResult[]>;
  /** Every key an op needs held. */
  keysOf(op: WriteOp): LockKey[];
}

/**
 * A lock wait ran out, a deadlock, or a create that met a row it should have
 * been serialized against: retry the whole call, never part of it.
 */
export class WriteContentionError extends Error {
  override name = "WriteContentionError";
  readonly sqlState: string | undefined;
  /** The position in the call's ops of the op that raised it, when one did. */
  opIndex?: number;
  constructor(message: string, sqlState: string | undefined, options?: { cause?: unknown }) {
    super(message, options);
    this.sqlState = sqlState;
  }
}

/** An op that cannot apply: an endpoint that is not there, a term outside the vocabulary. */
export class WriteRefusedError extends Error {
  override name = "WriteRefusedError";
  /** The position in the call's ops of the op that was refused, when one was. */
  opIndex?: number;
}

/** Stamps one of the unit's own errors with the op it came from. */
function at(err: unknown, opIndex: number): unknown {
  if (err instanceof WriteRefusedError || err instanceof WriteContentionError) {
    err.opIndex ??= opIndex;
  }
  return err;
}

const CONTENTION = new Set([
  "55P03", // lock_not_available: lock_timeout fired
  "40P01", // deadlock_detected
  "40001", // serialization_failure
]);
const UNIQUE_VIOLATION = "23505";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONTRACT_NOTE =
  "Each call takes its whole key set as one canonically sorted batch, which is what keeps two calls from waiting on each other in a circle. Composing several write calls inside one caller transaction breaks that ordering and can wedge exactly like this — retry, or express the work as a single call.";

/** The SQLSTATE behind an error if it means "someone else had it", else undefined. */
export function contentionCode(err: unknown): string | undefined {
  const code = pgCode(err);
  return code !== undefined && CONTENTION.has(code) ? code : undefined;
}

export function entityLockKey(key: EntityKey): LockKey {
  return [key.kind, key.slug];
}

/** Refs contend on their natural key, not only on the entity they point at. */
export function refLockKey(surface: string, nativeId: string): LockKey {
  return [`surface:${surface}`, nativeId];
}

const keyText = (key: LockKey): string => `${key[0]} ${key[1]}`;

/** Deduplicated and in the canonical, locale-independent order every caller locks in. */
export function sortLockKeys(keys: readonly LockKey[]): LockKey[] {
  const unique = new Map<string, { text: string; key: LockKey }>();
  for (const key of keys) {
    // A null element would reach the database as NULL, and the lock function
    // answers NULL to that without locking anything.
    if (typeof key[0] !== "string" || typeof key[1] !== "string") {
      throw new WriteRefusedError(
        `write: a lock key must be two strings — got ${JSON.stringify(key)}. A key with a missing part would take no lock.`,
      );
    }
    unique.set(JSON.stringify(key), { text: keyText(key), key });
  }
  // By text, then by the exact form: two keys that read the same must still
  // come out in one order from every caller.
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...unique.entries()]
    .sort(([ja, a], [jb, b]) => order(a.text, b.text) || order(ja, jb))
    .map(([, entry]) => entry.key);
}

function checkTimeout(label: string, timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`${label}: lockTimeoutMs must be a positive integer`);
  }
}

/**
 * The lock protocol, in one statement pair: bound every lock wait in the
 * transaction, then take the keys as transaction advisory locks, deduplicated
 * and in canonical order, so two callers can never hold each other's next key.
 * A transaction that is not READ COMMITTED is refused before it waits: under
 * a snapshot, the reads that follow the lock would not see what the previous
 * holder committed, which is the whole point of waiting.
 */
async function takeLocks(tx: Sql, keys: readonly LockKey[], timeoutMs: number): Promise<void> {
  const ordered = sortLockKeys(keys);
  const [settings] = await tx.unsafe<{ timeout: string; isolation: string }>(
    "SELECT set_config('lock_timeout', $1, true) AS timeout, current_setting('transaction_isolation') AS isolation",
    [`${timeoutMs}ms`],
  );
  if (settings?.isolation !== "read committed") {
    throw new WriteRefusedError(
      `write: the transaction is ${settings?.isolation ?? "of unknown isolation"}, not read committed — a writer that waited for a lock would not see what the holder committed`,
    );
  }
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  if (first === undefined || last === undefined) return;
  let held: { timeout: string } | undefined;
  try {
    // The sorted subquery fixes the order: the outer scan takes each row's
    // lock as it reads it.
    [held] = await tx.unsafe<{ timeout: string }>(
      `SELECT count(pg_advisory_xact_lock(hashtext(k)::int, hashtext(s)::int)) AS taken,
              current_setting('lock_timeout') AS timeout
         FROM (SELECT t.key->>0 AS k, t.key->>1 AS s
                 FROM jsonb_array_elements($1::text::jsonb) WITH ORDINALITY AS t(key, o)
                ORDER BY t.o) AS ordered_keys`,
      [JSON.stringify(ordered)],
    );
  } catch (err) {
    const code = contentionCode(err);
    if (code === undefined) throw err;
    // Which key timed out is not knowable from one statement; name the set.
    const what =
      ordered.length === 1
        ? `${first[0]}/${first[1]}`
        : `${ordered.length} keys/${keyText(first)} … ${keyText(last)}`;
    throw new WriteContentionError(
      `write: gave up waiting ${timeoutMs}ms for the lock on ${what} — another writer holds it. ${CONTRACT_NOTE}`,
      code,
      { cause: err },
    );
  }
  // The timeout was set for the transaction. If the next statement no longer
  // sees it, there is no transaction: each statement committed on its own,
  // and the locks just taken are already released.
  if (held?.timeout !== settings.timeout) {
    throw new WriteRefusedError(
      "write: this handle is not inside a transaction — the locks were released as soon as they were taken. Open a transaction and pass its handle.",
    );
  }
}

/**
 * Takes `keys` inside a transaction the caller owns, for a caller that
 * composes several writes and has to hold the whole key set up front. Sets
 * `lock_timeout` for the transaction and refuses one that is not READ
 * COMMITTED. A
 * `TxSql`, never a pooled handle: there the lock would release the instant it
 * was taken. A lock wait that runs out is `WriteContentionError`.
 */
export async function acquireLocks(
  tx: TxSql,
  keys: readonly LockKey[],
  timeoutMs: number,
): Promise<void> {
  checkTimeout("acquireLocks", timeoutMs);
  await takeLocks(tx, keys, timeoutMs);
}

/**
 * Whether `toId` is reachable from `fromId` over active edges of `relType`.
 * UNION, not UNION ALL, so the walk ends even over a cycle that slipped in;
 * archived edges are not in the graph, which is what makes archiving the
 * repair for one.
 */
export async function edgeReaches(
  tx: Sql,
  spec: GraphSpec,
  relType: string,
  fromId: string,
  toId: string,
): Promise<boolean> {
  const R = table(spec, "relationships");
  const [hit] = await tx.unsafe<{ id: string }>(
    `WITH RECURSIVE reached(id) AS (
       SELECT r.target_id FROM ${R} r
        WHERE r.source_id = $1::uuid AND r.rel_type = $2 AND r.archived_at IS NULL
       UNION
       SELECT r.target_id FROM ${R} r JOIN reached a ON r.source_id = a.id
        WHERE r.rel_type = $2 AND r.archived_at IS NULL
     )
     SELECT id::text AS id FROM reached WHERE id = $3::uuid LIMIT 1`,
    [fromId, relType, toId],
  );
  return hit !== undefined;
}

/**
 * Keeps one edge type acyclic: refuses an edge onto itself and an edge whose
 * target already reaches its source. The walk reads rows the call does not
 * hold, so every relate of the type takes one shared key: two writes with
 * disjoint endpoints would otherwise each validate against a graph the other
 * is about to change, and close a cycle between them.
 */
export function acyclicRule(spec: GraphSpec, relType: string): EdgeRule {
  return {
    lockKey: [`rel:${relType}`, "all"],
    async check(tx, { source, target }) {
      if (source.id === target.id) {
        throw new WriteRefusedError(
          `relate: ${relType} cycle — ${source.kind}/${source.slug} cannot be ${relType} itself`,
        );
      }
      if (await edgeReaches(tx, spec, relType, target.id, source.id)) {
        throw new WriteRefusedError(
          `relate: ${relType} cycle — ${source.kind}/${source.slug} is already an ancestor of ${target.kind}/${target.slug}`,
        );
      }
    },
  };
}

interface StoredEntity extends EntityRow {
  readonly name: string;
  readonly description: string | null;
  readonly body: string | null;
  readonly attrs: Record<string, unknown>;
}

/** Collects parameters and hands back their placeholders. */
function binder(): { params: unknown[]; bind(value: unknown): string } {
  const params: unknown[] = [];
  return {
    params,
    bind(value) {
      params.push(value);
      return `$${params.length}`;
    },
  };
}

/**
 * The attrs a write will land, given the input and what is stored. Shallow by
 * design: a deep merge could not replace a nested object. It mirrors the SQL
 * `attrsSql` builds: this value decides "did attrs change", the SQL is what
 * lands.
 */
function mergedAttrs(
  prior: Record<string, unknown>,
  next: Readonly<Record<string, unknown>> | undefined,
  mode: AttrsMode,
  unset: readonly string[],
): Record<string, unknown> {
  // As the database will see it: JSON drops a key whose value is undefined.
  const sent =
    next === undefined ? undefined : (JSON.parse(JSON.stringify(next)) as Record<string, unknown>);
  if (mode === "replace") return sent ?? prior;
  const stripped = { ...prior };
  for (const key of unset) delete stripped[key];
  return sent === undefined ? stripped : { ...stripped, ...sent };
}

/**
 * The expression an UPDATE sets `attrs` to, or undefined when the op asks for
 * no attrs work. The merge runs in SQL on the stored value, never from the
 * read: a value read into the process and written back would reformat every
 * key the op did not name.
 */
function attrsSql(
  b: ReturnType<typeof binder>,
  next: Readonly<Record<string, unknown>> | undefined,
  mode: AttrsMode,
  unset: readonly string[],
): string | undefined {
  if (mode === "replace") {
    return next === undefined ? undefined : `${b.bind(JSON.stringify(next))}::text::jsonb`;
  }
  const base =
    unset.length === 0
      ? "attrs"
      : `(attrs - ARRAY(SELECT jsonb_array_elements_text(${b.bind(JSON.stringify(unset))}::text::jsonb)))`;
  if (next === undefined) return unset.length === 0 ? undefined : base;
  return `(${base} || ${b.bind(JSON.stringify(next))}::text::jsonb)`;
}

function describeShape(value: unknown): string {
  if (Array.isArray(value)) return "array with a non-string element";
  return value === null ? "null" : typeof value;
}

const notActive = (label: string, key: EntityKey): WriteRefusedError =>
  new WriteRefusedError(
    `${label}: no active ${key.kind} with slug "${key.slug}" — it does not exist, or it was archived by the time this write held its locks`,
  );

function withReason(summary: string, reason: string | undefined): string {
  return reason ? `${summary} (${reason})` : summary;
}

const isoOrNull = (value: string | null | undefined): string | null =>
  value == null ? null : new Date(value).toISOString();

export function writeUnit(input: GraphSpec, options: WriteUnitOptions): WriteUnit {
  const spec = graphSpec(input);
  const v = spec.vocabulary;
  const E = table(spec, "entities");
  const R = table(spec, "relationships");
  const S = table(spec, "surface_refs");
  const A = table(spec, "audit");
  const P = table(spec, "proposals");
  checkTimeout("writeUnit", options.lockTimeoutMs);
  const rules = options.edgeRules ?? {};
  for (const relType of Object.keys(rules)) {
    if (!v.edges.includes(relType)) {
      throw new Error(`writeUnit: edgeRules names "${relType}", which is not an edge type`);
    }
  }
  const extensions = options.extensions ?? {};
  const labelOf = (op: CoreOp["op"]): string => options.labels?.[op] ?? op;

  const extensionOf = (name: string): Extension => {
    const ext = own(extensions, name);
    if (!ext) throw new WriteRefusedError(`unknown extension op "${name}"`);
    return ext;
  };

  const ruleKeys = (relTypes: readonly string[]): LockKey[] =>
    relTypes.flatMap((t) => {
      const key = own(rules, t)?.lockKey;
      return key ? [key] : [];
    });

  const refKeys = (ref: RefKey | undefined): LockKey[] =>
    ref ? [refLockKey(ref.surface, ref.nativeId)] : [];

  function keysOf(op: WriteOp): LockKey[] {
    switch (op.op) {
      case "upsertEntity":
      case "updateEntity":
      case "archiveEntity":
      case "unarchiveEntity":
        return [entityLockKey(op)];
      case "addRef":
        return [entityLockKey(op.entity), refLockKey(op.surface, op.nativeId)];
      case "relate":
        return [
          entityLockKey(op.source),
          entityLockKey(op.target),
          ...refKeys(op.sourceRef),
          ...ruleKeys([op.relType]),
        ];
      case "archiveEdge":
        return [entityLockKey(op.source), entityLockKey(op.target)];
      case "reconcileEdges":
        return [
          entityLockKey(op.source),
          ...op.desired.map((d) => entityLockKey(d.target)),
          ...refKeys(op.sourceRef),
          ...ruleKeys(op.relTypes),
        ];
      case "archiveRef":
        // The slot only: the owner is what the read returns, so locking it
        // would take a lock out of canonical order.
        return [refLockKey(op.surface, op.nativeId)];
      case "propose":
        return [["proposal", op.type], ...op.candidates.map(entityLockKey)];
      case "extension":
        return [...extensionOf(op.name).keys(op.input)];
    }
  }

  // ---------------------------------------------------------------------
  // check: everything that can be refused without the database
  // ---------------------------------------------------------------------

  const checkKinds = (keys: readonly EntityKey[]): void => {
    for (const k of keys) {
      if (!v.kinds.includes(k.kind)) throw new WriteRefusedError(`unknown kind "${k.kind}"`);
      if (k.slug === "") throw new WriteRefusedError("empty slug");
    }
  };
  const checkEdge = (t: string): void => {
    if (!v.edges.includes(t)) throw new WriteRefusedError(`unknown edge type "${t}"`);
  };
  const checkSurface = (s: string): void => {
    if (!v.surfaces.includes(s)) throw new WriteRefusedError(`unknown surface "${s}"`);
  };
  const roleMissing = (
    relType: string,
    value: string | null | undefined,
    a: EntityKey,
    b: EntityKey,
  ): boolean => {
    const rule = v.roles[relType];
    const needed =
      rule === "required" ||
      (rule === "between-persons" && a.kind === "person" && b.kind === "person");
    return needed && (value == null || value.trim() === "");
  };
  const needsRole = (relType: string, a: EntityKey, b: EntityKey): WriteRefusedError =>
    new WriteRefusedError(`${relType} between ${a.kind} and ${b.kind} needs a role`);
  /**
   * Before the database: only a role the op states and leaves blank. A role
   * the op does not state keeps the stored one, so whether one is missing is
   * known only on the create path, which asks again.
   */
  const checkStatedRole = (
    relType: string,
    value: string | null | undefined,
    a: EntityKey,
    b: EntityKey,
  ): void => {
    if (value !== undefined && roleMissing(relType, value, a, b)) throw needsRole(relType, a, b);
  };
  const checkAttrs = (label: string, op: AttrsInput): void => {
    // `attrs.aliases` is what the alias tier of resolve matches on. A bare
    // string stores cleanly and then never matches, so it is refused here.
    if (op.attrs && "aliases" in op.attrs) {
      const { aliases } = op.attrs;
      if (!Array.isArray(aliases) || aliases.some((entry) => typeof entry !== "string")) {
        throw new WriteRefusedError(
          `${label}: attrs.aliases must be an array of strings — got ${describeShape(aliases)}. Aliases are what resolve()'s alias tier folds and matches on; any other shape stores cleanly and then never matches anything.`,
        );
      }
    }
    if (op.attrsMode === "replace" && (op.attrsUnset?.length ?? 0) > 0) {
      throw new WriteRefusedError(
        `${label}: attrsUnset is not valid with attrsMode "replace" — replace already drops every key you did not name. Drop attrsUnset, or switch to the default "merge" mode.`,
      );
    }
  };

  function check(op: WriteOp): void {
    switch (op.op) {
      case "upsertEntity":
      case "updateEntity":
        checkKinds([op]);
        checkAttrs(labelOf(op.op), op);
        return;
      case "archiveEntity":
      case "unarchiveEntity":
        checkKinds([op]);
        if (op.id !== undefined && !UUID.test(op.id)) {
          throw new WriteRefusedError(`${labelOf(op.op)}: id "${op.id}" is not a uuid`);
        }
        return;
      case "addRef":
        checkSurface(op.surface);
        checkKinds([op.entity]);
        if (op.snapshotAsOf != null && Number.isNaN(new Date(op.snapshotAsOf).getTime())) {
          throw new WriteRefusedError(
            `${labelOf("addRef")}: snapshotAsOf "${op.snapshotAsOf}" is not a time`,
          );
        }
        return;
      case "relate":
        checkEdge(op.relType);
        checkStatedRole(op.relType, op.role, op.source, op.target);
        if (op.sourceRef) checkSurface(op.sourceRef.surface);
        checkKinds([op.source, op.target]);
        // An edge's attrs carry no aliases, so only the unset rule applies.
        if (op.attrsMode === "replace" && (op.attrsUnset?.length ?? 0) > 0) {
          checkAttrs(labelOf("relate"), { attrsMode: op.attrsMode, attrsUnset: op.attrsUnset });
        }
        return;
      case "archiveEdge":
        checkEdge(op.relType);
        checkKinds([op.source, op.target]);
        return;
      case "reconcileEdges": {
        for (const t of op.relTypes) checkEdge(t);
        const seen = new Set<string>();
        for (const d of op.desired) {
          checkStatedRole(d.relType, d.role, op.source, d.target);
          // The same edge twice with two roles would flip the role on every run.
          const triple = JSON.stringify([d.relType, d.target.kind, d.target.slug]);
          if (seen.has(triple)) {
            throw new WriteRefusedError(
              `${labelOf("reconcileEdges")}: ${d.relType} to ${d.target.kind}/${d.target.slug} is desired twice`,
            );
          }
          seen.add(triple);
          if (!op.relTypes.includes(d.relType)) {
            throw new WriteRefusedError(
              `${labelOf("reconcileEdges")}: ${d.relType} is not in relTypes`,
            );
          }
        }
        if (op.sourceRef) checkSurface(op.sourceRef.surface);
        checkKinds([op.source, ...op.desired.map((d) => d.target)]);
        return;
      }
      case "archiveRef":
        checkSurface(op.surface);
        return;
      case "propose":
        checkKinds([...op.candidates]);
        return;
      case "extension":
        extensionOf(op.name).check?.(op.input);
    }
  }

  // ---------------------------------------------------------------------
  // shared reads and the audit sink
  // ---------------------------------------------------------------------

  async function writeAudits(tx: Sql, actor: string, rows: readonly AuditRow[]): Promise<void> {
    if (!options.audit || rows.length === 0) return;
    const only = rows.length === 1 ? rows[0] : undefined;
    if (only) {
      await tx.unsafe(
        `INSERT INTO ${A} (actor, action, entity_id, entity_kind, slug, undo_payload, diff_summary, created_at)
         VALUES ($1, $2, $3::uuid, $4, $5, $6::text::jsonb, $7, clock_timestamp())`,
        [
          actor,
          only.action,
          only.entityId,
          only.entityKind ?? null,
          only.slug ?? null,
          only.undo == null ? null : stableJson(only.undo),
          only.summary ?? null,
        ],
      );
      return;
    }
    // One statement for many rows; each row still reads the clock itself, in order.
    await tx.unsafe(
      `INSERT INTO ${A} (actor, action, entity_id, entity_kind, slug, undo_payload, diff_summary, created_at)
       SELECT $1, t.r->>'action', (t.r->>'entityId')::uuid, t.r->>'entityKind', t.r->>'slug',
              NULLIF(t.r->'undo', 'null'::jsonb), t.r->>'summary', clock_timestamp()
         FROM jsonb_array_elements($2::text::jsonb) WITH ORDINALITY AS t(r, o)
        ORDER BY t.o`,
      [
        actor,
        JSON.stringify(
          rows.map((row) => ({
            action: row.action,
            entityId: row.entityId,
            entityKind: row.entityKind ?? null,
            slug: row.slug ?? null,
            undo: row.undo ?? null,
            summary: row.summary ?? null,
          })),
        ),
      ],
    );
  }

  async function findRow(tx: Sql, key: EntityKey): Promise<EntityRow | null> {
    const [row] = await tx.unsafe<EntityRow>(
      `SELECT id, kind, slug FROM ${E} WHERE slug = $1 AND kind = $2 AND archived_at IS NULL LIMIT 1`,
      [key.slug, key.kind],
    );
    return row ? { id: row.id, kind: row.kind, slug: row.slug } : null;
  }

  async function mustFindRow(tx: Sql, key: EntityKey, label: string): Promise<EntityRow> {
    const found = await findRow(tx, key);
    if (!found) {
      throw notActive(label, key);
    }
    return found;
  }

  async function findStored(tx: Sql, key: EntityKey): Promise<StoredEntity | null> {
    const [row] = await tx.unsafe<Omit<StoredEntity, "attrs"> & { attrs: string }>(
      `SELECT id, kind, slug, name, description, body, attrs::text AS attrs FROM ${E}
        WHERE slug = $1 AND kind = $2 AND archived_at IS NULL LIMIT 1`,
      [key.slug, key.kind],
    );
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      slug: row.slug,
      name: row.name,
      description: row.description,
      body: row.body,
      attrs: parseJson<Record<string, unknown> | null>(row.attrs) ?? {},
    };
  }

  /**
   * The active ref a write names as its provenance. Its slot is locked, so a
   * miss is not a race: the caller named a ref that is not there, and an edge
   * stamped with nothing would lose its provenance for good.
   */
  async function refId(tx: Sql, key: RefKey | undefined, label: string): Promise<string | null> {
    if (!key) return null;
    const [row] = await tx.unsafe<{ id: string }>(
      `SELECT id FROM ${S} WHERE surface = $1 AND native_id = $2 AND archived_at IS NULL`,
      [key.surface, key.nativeId],
    );
    if (!row) {
      throw new WriteRefusedError(
        `${label}: sourceRef ${key.surface}:${key.nativeId} is not an active ref — add it first (an addRef earlier in the same call counts)`,
      );
    }
    return row.id;
  }

  /**
   * A create that meets a unique violation was not serialized against the
   * writer that made the row: it did not hold the lock, or the other writer
   * skipped it. Either way the answer is the caller's retry.
   */
  async function created<T>(what: string, insert: () => Promise<T>): Promise<T> {
    try {
      return await insert();
    } catch (err) {
      if (pgCode(err) !== UNIQUE_VIOLATION) throw err;
      throw new WriteContentionError(
        `${what} already exists, but this call reached the create path — a writer did not hold the advisory lock that serializes creators. Nothing was written. Retry the call.`,
        UNIQUE_VIOLATION,
        { cause: err },
      );
    }
  }

  interface Call {
    readonly tx: TxSql;
    readonly actor: string;
  }

  const audit = (c: Call, row: AuditRow): Promise<void> => writeAudits(c.tx, c.actor, [row]);

  // ---------------------------------------------------------------------
  // entities
  // ---------------------------------------------------------------------

  type EntityWrite = Extract<CoreOp, { op: "upsertEntity" | "updateEntity" }>;

  /**
   * The create half of the upsert. No ON CONFLICT fallback: the advisory lock
   * is the mechanism, and a conflict here means it was not held. Recovering
   * silently would write a partial intent over a row the call never read and
   * audit a create for an entity that already existed.
   */
  async function createEntity(
    c: Call,
    op: Extract<CoreOp, { op: "upsertEntity" }>,
  ): Promise<OpResult> {
    let created: { id: string } | undefined;
    try {
      [created] = await c.tx.unsafe<{ id: string }>(
        `INSERT INTO ${E} (slug, kind, name, description, body, attrs, actor)
         VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7) RETURNING id`,
        [
          op.slug,
          op.kind,
          op.name,
          op.description ?? null,
          op.body ?? null,
          JSON.stringify(op.attrs ?? {}),
          c.actor,
        ],
      );
    } catch (err) {
      if (pgCode(err) === UNIQUE_VIOLATION) {
        throw new WriteContentionError(
          `${labelOf("upsertEntity")}: an active ${op.kind}/${op.slug} already exists, but this call reached the create path — it did not hold the advisory lock that serializes creators. Nothing was written. Retry the call.`,
          UNIQUE_VIOLATION,
          { cause: err },
        );
      }
      throw err;
    }
    if (!created) {
      throw new Error(
        `${labelOf("upsertEntity")}: insert returned no row for ${op.kind}/${op.slug}`,
      );
    }
    await audit(c, {
      action: "entity.create",
      entityId: created.id,
      entityKind: op.kind,
      slug: op.slug,
      undo: { entityId: created.id, prior: null },
      summary: `created ${op.kind}/${op.slug}`,
    });
    return { op: op.op, id: created.id, change: "created" };
  }

  async function writeEntity(c: Call, op: EntityWrite): Promise<OpResult> {
    const label = labelOf(op.op);
    const mode = op.attrsMode ?? "merge";
    const unset = op.attrsUnset ?? [];
    const prior = await findStored(c.tx, op);
    if (!prior) {
      // A create has no prior attrs, so there is nothing for attrsUnset to drop.
      if (op.op === "upsertEntity") return createEntity(c, op);
      // No name to create a row with: a miss is a stale slug or an archived row.
      throw notActive(label, op);
    }

    const b = binder();
    const id = b.bind(prior.id);
    const sets: string[] = [];
    if (op.name !== undefined) sets.push(`name = ${b.bind(op.name)}`);
    if (op.description !== undefined) sets.push(`description = ${b.bind(op.description)}`);
    if (op.body !== undefined) sets.push(`body = ${b.bind(op.body)}`);
    const attrsUpdate = attrsSql(b, op.attrs, mode, unset);
    if (attrsUpdate !== undefined) sets.push(`attrs = ${attrsUpdate}`);
    sets.push("updated_at = now()");

    const bodyChanged = op.body !== undefined && op.body !== prior.body;
    const changed = [
      op.name !== undefined && op.name !== prior.name ? "name" : null,
      op.description !== undefined && op.description !== prior.description ? "description" : null,
      bodyChanged ? "body" : null,
      stableJson(mergedAttrs(prior.attrs, op.attrs, mode, unset)) !== stableJson(prior.attrs)
        ? "attrs"
        : null,
    ].filter((field): field is string => field !== null);
    if (changed.length === 0 && !op.touch) return { op: op.op, id: prior.id, change: "unchanged" };

    // Before the write: a patch function that throws must not leave a changed
    // row without its audit row.
    const patch =
      bodyChanged && options.bodyPatch
        ? options.bodyPatch(`${op.kind}/${op.slug}`, prior.body ?? "", op.body ?? "")
        : undefined;
    await c.tx.unsafe(`UPDATE ${E} SET ${sets.join(", ")} WHERE id = ${id}::uuid`, b.params);

    // Without a patch function the prior body rides along when it changed. A
    // null prior body always does: a patch cannot say "there was none".
    const carryBody = prior.body === null || (bodyChanged && patch === undefined);
    await audit(c, {
      action: "entity.update",
      entityId: prior.id,
      entityKind: op.kind,
      slug: op.slug,
      undo: {
        entityId: prior.id,
        prior: {
          ...(op.name !== undefined ? { name: prior.name } : {}),
          description: prior.description,
          attrs: prior.attrs,
          ...(carryBody ? { body: prior.body } : {}),
        },
        ...(patch !== undefined ? { bodyPatch: patch } : {}),
      },
      summary: changed.length ? `updated ${changed.join(", ")}` : "no field changes",
    });
    return { op: op.op, id: prior.id, change: changed.length ? "updated" : "touched" };
  }

  async function archiveEntity(
    c: Call,
    op: Extract<CoreOp, { op: "archiveEntity" }>,
  ): Promise<OpResult> {
    const prior = await findRow(c.tx, op);
    if (!prior) return { op: op.op, id: null, change: "unchanged" };
    if (op.id !== undefined && op.id.toLowerCase() !== prior.id) {
      return { op: op.op, id: prior.id, change: "unchanged" };
    }
    if (op.unlessActiveRefs) {
      const [held] = await c.tx.unsafe<{ id: string }>(
        `SELECT id FROM ${S} WHERE entity_id = $1::uuid AND archived_at IS NULL LIMIT 1`,
        [prior.id],
      );
      if (held) return { op: op.op, id: prior.id, change: "unchanged" };
    }
    await c.tx.unsafe(
      `UPDATE ${E} SET archived_at = now(), updated_at = now() WHERE id = $1::uuid`,
      [prior.id],
    );
    await audit(c, {
      action: "entity.archive",
      entityId: prior.id,
      entityKind: op.kind,
      slug: op.slug,
      // Undo is an unarchive: the row never leaves.
      undo: { entityId: prior.id, prior: { archivedAt: null } },
      summary: withReason(`archived ${op.kind}/${op.slug}`, op.reason),
    });
    return { op: op.op, id: prior.id, change: "archived" };
  }

  async function unarchiveEntity(
    c: Call,
    op: Extract<CoreOp, { op: "unarchiveEntity" }>,
  ): Promise<OpResult> {
    const label = labelOf(op.op);
    const [prior] = await c.tx.unsafe<{
      id: string;
      kind: string;
      slug: string;
      archived_at: string | null;
    }>(`SELECT id, kind, slug, archived_at::text AS archived_at FROM ${E} WHERE id = $1::uuid`, [
      op.id,
    ]);
    if (!prior) {
      throw new WriteRefusedError(
        `${label}: no entity with id ${op.id} — refusing to guess which row ${op.kind}/${op.slug} meant. Nothing was written.`,
      );
    }
    // The id is the row; kind and slug are what this call locked. A mismatch
    // means the write would run outside the lock it took.
    if (prior.kind !== op.kind || prior.slug !== op.slug) {
      throw new WriteRefusedError(
        `${label}: entity ${op.id} is ${prior.kind}/${prior.slug}, but this call locked ${op.kind}/${op.slug} — the write would land outside the lock it holds. Nothing was written.`,
      );
    }
    if (prior.archived_at === null) {
      throw new WriteRefusedError(
        `${label}: ${op.kind}/${op.slug} (id ${op.id}) is not archived — nothing to unarchive. Refusing rather than writing an audit row for a change that did not happen.`,
      );
    }
    // Archiving frees the slug, so something may hold it by now. The bare
    // UPDATE would fail on the unique index naming neither entity.
    const occupant = await findRow(c.tx, op);
    if (occupant) {
      throw new WriteRefusedError(
        `${label}: ${op.kind}/${op.slug} is already held by an ACTIVE entity (id ${occupant.id}), so bringing id ${op.id} back would violate entities_slug_kind_active_uq. Archiving frees the slug and something has taken it since. Adjudicate the two rows by hand (merge or re-key one of them), then re-run. Nothing was written.`,
      );
    }
    await c.tx.unsafe(
      `UPDATE ${E} SET archived_at = NULL, updated_at = now() WHERE id = $1::uuid`,
      [prior.id],
    );
    await audit(c, {
      action: "entity.unarchive",
      entityId: prior.id,
      entityKind: op.kind,
      slug: op.slug,
      // Undo is the re-archive, carrying the exact stamp this call cleared.
      undo: { entityId: prior.id, prior: { archivedAt: prior.archived_at } },
      summary: `unarchived ${op.kind}/${op.slug}`,
    });
    return { op: op.op, id: prior.id, change: "unarchived" };
  }

  // ---------------------------------------------------------------------
  // relationships
  // ---------------------------------------------------------------------

  interface ActiveEdge {
    readonly id: string;
    readonly role: string | null;
    readonly attrs: Record<string, unknown>;
  }

  /**
   * Only an active edge holds the triple: the unique index is partial, so an
   * archived row counted as present would hand back a dead id and quietly
   * refuse to re-create the edge.
   */
  async function findActiveEdge(
    tx: Sql,
    sourceId: string,
    targetId: string,
    relType: string,
  ): Promise<ActiveEdge | null> {
    const [row] = await tx.unsafe<{ id: string; role: string | null; attrs: string }>(
      `SELECT id, role, attrs::text AS attrs FROM ${R}
        WHERE source_id = $1::uuid AND target_id = $2::uuid AND rel_type = $3 AND archived_at IS NULL
        LIMIT 1`,
      [sourceId, targetId, relType],
    );
    if (!row) return null;
    return {
      id: row.id,
      role: row.role,
      attrs: parseJson<Record<string, unknown> | null>(row.attrs) ?? {},
    };
  }

  async function relateRows(
    c: Call,
    source: EntityRow,
    target: EntityRow,
    edge: {
      readonly relType: string;
      readonly role?: string | null;
      readonly sourceRefId: string | null;
    } & AttrsInput,
  ): Promise<{ id: string; change: Change }> {
    const mode = edge.attrsMode ?? "merge";
    const unset = edge.attrsUnset ?? [];
    const existing = await findActiveEdge(c.tx, source.id, target.id, edge.relType);
    const arrow = `${source.slug} -[${edge.relType}]-> ${target.slug}`;
    if (existing) {
      const roleChanged = edge.role !== undefined && edge.role !== existing.role;
      const attrsChanged =
        stableJson(mergedAttrs(existing.attrs, edge.attrs, mode, unset)) !==
        stableJson(existing.attrs);
      // A repeat relate that changes nothing changed nothing: an edge has no
      // updated_at to move, so an audit row would record a write that never
      // happened.
      if (!roleChanged && !attrsChanged) return { id: existing.id, change: "unchanged" };
      // Bound only when written: one driver refuses a value the statement
      // does not name.
      const b = binder();
      const id = b.bind(existing.id);
      const sets: string[] = [];
      if (attrsChanged) sets.push(`attrs = ${attrsSql(b, edge.attrs, mode, unset)}`);
      if (roleChanged) sets.push(`role = ${b.bind(edge.role ?? null)}`);
      await c.tx.unsafe(`UPDATE ${R} SET ${sets.join(", ")} WHERE id = ${id}::uuid`, b.params);
      await audit(c, {
        action: "relationship.update",
        entityId: source.id,
        entityKind: source.kind,
        slug: source.slug,
        undo: {
          relationshipId: existing.id,
          prior: { role: existing.role, attrs: existing.attrs },
        },
        summary: `${arrow}: ${[roleChanged ? "role" : null, attrsChanged ? "attrs" : null]
          .filter(Boolean)
          .join(", ")} updated`,
      });
      return { id: existing.id, change: "updated" };
    }

    if (roleMissing(edge.relType, edge.role, source, target)) {
      throw needsRole(edge.relType, source, target);
    }
    // Only an edge that is about to land: a rule that counts the source's
    // edges would otherwise refuse the one already there on every re-run.
    await own(rules, edge.relType)?.check(c.tx, { source, target, relType: edge.relType });
    const b = binder();
    const columns = ["source_id", "target_id", "rel_type", "role", "attrs", "actor"];
    const values = [
      `${b.bind(source.id)}::uuid`,
      `${b.bind(target.id)}::uuid`,
      b.bind(edge.relType),
      b.bind(edge.role ?? null),
      `${b.bind(JSON.stringify(edge.attrs ?? {}))}::text::jsonb`,
      b.bind(c.actor),
    ];
    if (edge.sourceRefId !== null) {
      columns.push("source_ref_id");
      values.push(`${b.bind(edge.sourceRefId)}::uuid`);
    }
    const [row] = await created(`${labelOf("relate")}: an active ${arrow}`, () =>
      c.tx.unsafe<{ id: string }>(
        `INSERT INTO ${R} (${columns.join(", ")}) VALUES (${values.join(", ")}) RETURNING id`,
        b.params,
      ),
    );
    if (!row) throw new Error(`${labelOf("relate")}: insert returned no row for ${arrow}`);
    await audit(c, {
      action: "relationship.create",
      entityId: source.id,
      entityKind: source.kind,
      slug: source.slug,
      undo: {
        relationshipId: row.id,
        sourceId: source.id,
        targetId: target.id,
        relType: edge.relType,
        prior: null,
      },
      summary: arrow,
    });
    return { id: row.id, change: "created" };
  }

  /** Archives or deletes one active edge, with the audit row that can bring it back. */
  async function retireEdge(
    c: Call,
    source: EntityRow,
    target: { readonly id: string; readonly slug: string },
    relType: string,
    edge: ActiveEdge,
    policy: "archive" | "delete",
    reason: string | undefined,
  ): Promise<void> {
    const verb = policy === "delete" ? "deleted" : "archived";
    // A deleted row is gone, so its undo has to carry what an archived row
    // keeps on itself.
    let gone: { source_ref_id: string | null; actor: string; created_at: string } | undefined;
    if (policy === "delete") {
      [gone] = await c.tx.unsafe<NonNullable<typeof gone>>(
        `DELETE FROM ${R} WHERE id = $1::uuid
         RETURNING source_ref_id, actor, ${iso("created_at")} AS created_at`,
        [edge.id],
      );
    } else {
      await c.tx.unsafe(`UPDATE ${R} SET archived_at = now() WHERE id = $1::uuid`, [edge.id]);
    }
    await audit(c, {
      action: `relationship.${policy}`,
      entityId: source.id,
      entityKind: source.kind,
      slug: source.slug,
      // Role and attrs ride along so a reversal restores the edge as it
      // stood. The triple does too: replaying the undo can collide with an
      // edge created since, and the payload has to name it on its own.
      undo: {
        relationshipId: edge.id,
        sourceId: source.id,
        targetId: target.id,
        relType,
        prior: {
          archivedAt: null,
          role: edge.role,
          attrs: edge.attrs,
          ...(gone
            ? { sourceRefId: gone.source_ref_id, actor: gone.actor, createdAt: gone.created_at }
            : {}),
        },
      },
      summary: withReason(`${verb} ${source.slug} -[${relType}]-> ${target.slug}`, reason),
    });
  }

  async function reconcileEdges(
    c: Call,
    op: Extract<CoreOp, { op: "reconcileEdges" }>,
  ): Promise<OpResult> {
    const source = await mustFindRow(c.tx, op.source, `${labelOf(op.op)} source`);
    const label = labelOf(op.op);
    const sourceRefId = await refId(c.tx, op.sourceRef, label);
    const targets: EntityRow[] = [];
    for (const d of op.desired) targets.push(await mustFindRow(c.tx, d.target, `${label} target`));
    const wanted = new Set(op.desired.map((d, i) => `${d.relType} ${targets[i]?.id}`));
    const active = await c.tx.unsafe<{
      id: string;
      target_id: string;
      target_slug: string;
      rel_type: string;
      role: string | null;
      attrs: string;
    }>(
      `SELECT r.id, r.target_id, t.slug AS target_slug, r.rel_type, r.role, r.attrs::text AS attrs
         FROM ${R} r JOIN ${E} t ON t.id = r.target_id
        WHERE r.source_id = $1::uuid AND r.archived_at IS NULL
          AND r.rel_type IN (SELECT jsonb_array_elements_text($2::text::jsonb))
        ORDER BY r.created_at, r.id`,
      [source.id, JSON.stringify(op.relTypes)],
    );
    const edges: { id: string; change: Change }[] = [];
    // Retire first: a rule that reads the source's other edges (one parent
    // at a time) must see the old edge gone before the new one arrives.
    for (const row of active) {
      if (wanted.has(`${row.rel_type} ${row.target_id}`)) continue;
      await retireEdge(
        c,
        source,
        { id: row.target_id, slug: row.target_slug },
        row.rel_type,
        {
          id: row.id,
          role: row.role,
          attrs: parseJson<Record<string, unknown> | null>(row.attrs) ?? {},
        },
        op.policy,
        undefined,
      );
      edges.push({ id: row.id, change: op.policy === "delete" ? "deleted" : "archived" });
    }
    for (const [i, d] of op.desired.entries()) {
      const target = targets[i];
      if (!target) continue;
      edges.push(
        await relateRows(c, source, target, { relType: d.relType, role: d.role, sourceRefId }),
      );
    }
    const changed = edges.some((e) => e.change !== "unchanged");
    return { op: op.op, id: source.id, change: changed ? "updated" : "unchanged", edges };
  }

  // ---------------------------------------------------------------------
  // surface refs
  // ---------------------------------------------------------------------

  async function addRef(c: Call, op: Extract<CoreOp, { op: "addRef" }>): Promise<OpResult> {
    const label = labelOf(op.op);
    const entity = await mustFindRow(c.tx, op.entity, `${label} entity`);
    // Read after the slot lock: whatever this returns is the row this call
    // overwrites, so the undo prior is a link in the chain, not a stale read.
    const [existing] = await c.tx.unsafe<{
      id: string;
      entity_id: string;
      url: string | null;
      content_hash: string | null;
      snapshot_as_of: string | null;
      missing_since: string | null;
    }>(
      `SELECT id, entity_id, url, content_hash, ${iso("snapshot_as_of")} AS snapshot_as_of,
              ${iso("missing_since")} AS missing_since
         FROM ${S} WHERE surface = $1 AND native_id = $2 AND archived_at IS NULL LIMIT 1`,
      [op.surface, op.nativeId],
    );
    const snapshot = isoOrNull(op.snapshotAsOf);

    if (existing) {
      const changed =
        existing.entity_id !== entity.id ||
        (op.url !== undefined && op.url !== existing.url) ||
        (op.contentHash !== undefined && op.contentHash !== existing.content_hash) ||
        (op.snapshotAsOf !== undefined && snapshot !== existing.snapshot_as_of) ||
        existing.missing_since !== null;
      if (!changed && !op.touch) return { op: op.op, id: existing.id, change: "unchanged" };
      const b = binder();
      const id = b.bind(existing.id);
      const sets = [`entity_id = ${b.bind(entity.id)}::uuid`];
      if (op.url !== undefined) sets.push(`url = ${b.bind(op.url)}`);
      if (op.contentHash !== undefined) sets.push(`content_hash = ${b.bind(op.contentHash)}`);
      if (op.snapshotAsOf !== undefined) {
        sets.push(`snapshot_as_of = ${b.bind(snapshot)}::timestamptz`);
      }
      if (existing.missing_since !== null) sets.push("missing_since = NULL");
      sets.push("ingested_at = now()");
      await c.tx.unsafe(`UPDATE ${S} SET ${sets.join(", ")} WHERE id = ${id}::uuid`, b.params);
      await audit(c, {
        action: "surface_ref.update",
        entityId: entity.id,
        entityKind: entity.kind,
        slug: entity.slug,
        undo: {
          surfaceRefId: existing.id,
          prior: {
            entityId: existing.entity_id,
            url: existing.url,
            snapshotAsOf: existing.snapshot_as_of,
            ...(existing.content_hash !== null || op.contentHash != null
              ? { contentHash: existing.content_hash }
              : {}),
            ...(existing.missing_since !== null ? { missingSince: existing.missing_since } : {}),
          },
        },
        summary: `${op.surface}:${op.nativeId} re-ingested`,
      });
      return {
        op: op.op,
        id: existing.id,
        change: changed ? "updated" : "touched",
        ...(existing.entity_id !== entity.id ? { repointedFrom: existing.entity_id } : {}),
      };
    }

    const b = binder();
    const columns = ["entity_id", "surface", "native_id", "url", "snapshot_as_of"];
    const values = [
      `${b.bind(entity.id)}::uuid`,
      b.bind(op.surface),
      b.bind(op.nativeId),
      b.bind(op.url ?? null),
      `${b.bind(snapshot)}::timestamptz`,
    ];
    if (op.contentHash != null) {
      columns.push("content_hash");
      values.push(b.bind(op.contentHash));
    }
    let row: { id: string } | undefined;
    try {
      [row] = await c.tx.unsafe<{ id: string }>(
        `INSERT INTO ${S} (${columns.join(", ")}) VALUES (${values.join(", ")}) RETURNING id`,
        b.params,
      );
    } catch (err) {
      if (pgCode(err) === UNIQUE_VIOLATION) {
        throw new WriteContentionError(
          `${label}: ${op.surface}:${op.nativeId} was claimed by another writer between this call's read and its insert. Nothing was written. Retry the call.`,
          UNIQUE_VIOLATION,
          { cause: err },
        );
      }
      throw err;
    }
    if (!row) throw new Error(`${label}: insert returned no row for ${op.surface}:${op.nativeId}`);
    await audit(c, {
      action: "surface_ref.create",
      entityId: entity.id,
      entityKind: entity.kind,
      slug: entity.slug,
      undo: { surfaceRefId: row.id, prior: null },
      summary: `${op.surface}:${op.nativeId} → ${entity.kind}/${entity.slug}`,
    });
    return { op: op.op, id: row.id, change: "created" };
  }

  async function archiveRef(c: Call, op: Extract<CoreOp, { op: "archiveRef" }>): Promise<OpResult> {
    // The owner comes back with the ref, archived or not: the audit row names
    // the entity that just lost it.
    const [existing] = await c.tx.unsafe<{
      id: string;
      entity_id: string;
      url: string | null;
      content_hash: string | null;
      snapshot_as_of: string | null;
      owner_kind: string;
      owner_slug: string;
    }>(
      `SELECT r.id, r.entity_id, r.url, r.content_hash, ${iso("r.snapshot_as_of")} AS snapshot_as_of,
              e.kind AS owner_kind, e.slug AS owner_slug
         FROM ${S} r JOIN ${E} e ON e.id = r.entity_id
        WHERE r.surface = $1 AND r.native_id = $2 AND r.archived_at IS NULL LIMIT 1`,
      [op.surface, op.nativeId],
    );
    if (!existing) return { op: op.op, id: null, change: "unchanged" };
    await c.tx.unsafe(`UPDATE ${S} SET archived_at = now() WHERE id = $1::uuid`, [existing.id]);
    await audit(c, {
      action: "surface_ref.archive",
      entityId: existing.entity_id,
      entityKind: existing.owner_kind,
      slug: existing.owner_slug,
      // The natural key rides along: replaying the undo can collide with a
      // ref made since, and the payload has to name the slot on its own.
      undo: {
        surfaceRefId: existing.id,
        surface: op.surface,
        nativeId: op.nativeId,
        prior: {
          archivedAt: null,
          entityId: existing.entity_id,
          url: existing.url,
          snapshotAsOf: existing.snapshot_as_of,
          ...(existing.content_hash !== null ? { contentHash: existing.content_hash } : {}),
        },
      },
      summary: withReason(
        `un-paired ${op.surface}:${op.nativeId} from ${existing.owner_kind}/${existing.owner_slug}`,
        op.reason,
      ),
    });
    return { op: op.op, id: existing.id, change: "archived" };
  }

  // ---------------------------------------------------------------------
  // proposals
  // ---------------------------------------------------------------------

  async function propose(c: Call, op: Extract<CoreOp, { op: "propose" }>): Promise<OpResult> {
    // Sorted and deduplicated: the same question asked in another order is the same question.
    const candidates = sortLockKeys(op.candidates.map(entityLockKey)).map(([kind, slug]) => ({
      kind,
      slug,
    }));
    const [open] = await c.tx.unsafe<{ id: string }>(
      `SELECT id FROM ${P} WHERE type = $1 AND status = 'open' AND candidates = $2::text::jsonb`,
      [op.type, stableJson(candidates)],
    );
    if (open) return { op: op.op, id: open.id, change: "unchanged" };
    const [row] = await created(
      `${labelOf("propose")}: an open ${op.type} proposal over these candidates`,
      () =>
        c.tx.unsafe<{ id: string }>(
          `INSERT INTO ${P} (type, summary, evidence, candidates, actor) VALUES ($1, $2, $3, $4::text::jsonb, $5) RETURNING id`,
          [op.type, op.summary, op.evidence, stableJson(candidates), c.actor],
        ),
    );
    if (!row) throw new Error(`${labelOf("propose")}: insert returned no row`);
    await audit(c, {
      action: "proposal.create",
      entityId: null,
      undo: { proposalId: row.id, prior: null },
      summary: `${op.type} proposed`,
    });
    return { op: op.op, id: row.id, change: "created" };
  }

  // ---------------------------------------------------------------------
  // dispatch
  // ---------------------------------------------------------------------

  async function applyCore(c: Call, op: CoreOp): Promise<OpResult> {
    switch (op.op) {
      case "upsertEntity":
      case "updateEntity":
        return writeEntity(c, op);
      case "archiveEntity":
        return archiveEntity(c, op);
      case "unarchiveEntity":
        return unarchiveEntity(c, op);
      case "addRef":
        return addRef(c, op);
      case "relate": {
        const label = labelOf(op.op);
        // Both endpoints are locked, so these reads, and every check built on
        // them, describe state no peer can move.
        const source = await mustFindRow(c.tx, op.source, `${label} source`);
        const target = await mustFindRow(c.tx, op.target, `${label} target`);
        const r = await relateRows(c, source, target, {
          relType: op.relType,
          role: op.role,
          attrs: op.attrs,
          attrsMode: op.attrsMode,
          attrsUnset: op.attrsUnset,
          sourceRefId: await refId(c.tx, op.sourceRef, label),
        });
        return { op: op.op, ...r };
      }
      case "archiveEdge": {
        const label = labelOf(op.op);
        const source = await mustFindRow(c.tx, op.source, `${label} source`);
        const target = await mustFindRow(c.tx, op.target, `${label} target`);
        const edge = await findActiveEdge(c.tx, source.id, target.id, op.relType);
        if (!edge) return { op: op.op, id: null, change: "unchanged" };
        await retireEdge(c, source, target, op.relType, edge, "archive", op.reason);
        return { op: op.op, id: edge.id, change: "archived" };
      }
      case "reconcileEdges":
        return reconcileEdges(c, op);
      case "archiveRef":
        return archiveRef(c, op);
      case "propose":
        return propose(c, op);
    }
  }

  async function applyOp(c: Call, op: WriteOp): Promise<OpResult> {
    if (op.op !== "extension") return applyCore(c, op);
    const ext = extensionOf(op.name);
    const held = new Set(ext.keys(op.input).map(keyText));
    // A row read without its lock can be archived by a peer before this op
    // links to it.
    const heldKey = (key: EntityKey): EntityKey => {
      if (!held.has(keyText(entityLockKey(key)))) {
        throw new WriteRefusedError(
          `extension "${op.name}" read ${key.kind}/${key.slug}, a key it did not declare — the read would run without its lock`,
        );
      }
      return key;
    };
    const value = await ext.apply(
      {
        tx: c.tx,
        actor: c.actor,
        audit: (row) => audit(c, row),
        audits: (rows) => writeAudits(c.tx, c.actor, rows),
        entity: (key) => findRow(c.tx, heldKey(key)),
        mustEntity: (key, label) => mustFindRow(c.tx, heldKey(key), label),
        async run(inner) {
          check(inner);
          const outside = keysOf(inner).find((key) => !held.has(keyText(key)));
          if (outside) {
            throw new WriteRefusedError(
              `extension "${op.name}" ran ${inner.op} on ${outside[0]}/${outside[1]}, a key it did not declare — the op would run without its lock`,
            );
          }
          return applyCore(c, inner);
        },
      },
      op.input,
    );
    return { op: op.op, id: null, change: "applied", value };
  }

  return {
    keysOf,
    async apply(tx, actor, ops) {
      if (actor.trim() === "") throw new WriteRefusedError("actor is required");
      for (const [i, op] of ops.entries()) {
        try {
          check(op);
        } catch (err) {
          throw at(err, i);
        }
      }
      await takeLocks(tx, ops.flatMap(keysOf), options.lockTimeoutMs);
      const c: Call = { tx, actor };
      const results: OpResult[] = [];
      for (const [i, op] of ops.entries()) {
        try {
          results.push(await applyOp(c, op));
        } catch (err) {
          // Already ours: re-wrapping would bury the specific message.
          if (err instanceof WriteContentionError) throw at(err, i);
          const code = contentionCode(err);
          if (code === undefined) throw at(err, i);
          // Row-level contention inside the op: the same story as a lock
          // wait, and the caller needs the same advice, never the raw driver
          // text.
          throw at(
            new WriteContentionError(
              `write: the database gave up on this transaction under contention (SQLSTATE ${code}). ${CONTRACT_NOTE}`,
              code,
              { cause: err },
            ),
            i,
          );
        }
      }
      return results;
    },
  };
}
