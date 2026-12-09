/**
 * The write unit (target §3): the one way graph rows change. A call is one
 * list of operations applied in one transaction:
 *
 *   lock the call's whole key set, canonically sorted, with a bounded wait
 *   for each op in order: read the current row, compare, write only a change
 *   one audit row per change (when the audit sink is on)
 *
 * Every read an op makes happens with every lock already held, so a create
 * needs no ON CONFLICT and a compare is not a race. Archive is the default
 * for every row; a hard delete exists only as the `delete` policy of
 * `reconcileEdges`, for apps whose edge lifecycle is delete.
 */
import { pgCode, type TxSql } from "../db/index.ts";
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

export type AttrsMode = "merge" | "replace";

export type WriteOp =
  | {
      readonly op: "upsertEntity";
      readonly kind: string;
      readonly slug: string;
      readonly name: string;
      /** undefined keeps the stored value; null clears it. */
      readonly description?: string | null;
      readonly body?: string | null;
      readonly attrs?: Readonly<Record<string, unknown>>;
      /** Default merge: a shallow merge that keeps keys the call does not name. */
      readonly attrsMode?: AttrsMode;
    }
  | {
      readonly op: "addRef";
      readonly entity: EntityKey;
      readonly surface: string;
      readonly nativeId: string;
      readonly url?: string | null;
      readonly contentHash?: string | null;
      readonly snapshotAsOf?: string | null;
    }
  | {
      readonly op: "relate";
      readonly source: EntityKey;
      readonly target: EntityKey;
      readonly relType: string;
      readonly role?: string | null;
      readonly attrs?: Readonly<Record<string, unknown>>;
      /** The ref that first asserted the edge; stamped on create only. */
      readonly sourceRef?: RefKey;
    }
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

export type Change = "created" | "updated" | "unchanged" | "archived" | "deleted";

export interface OpResult {
  readonly op: WriteOp["op"];
  /** The row the op landed on; null when an archive found nothing active. */
  readonly id: string | null;
  readonly change: Change;
  /** reconcileEdges only: what happened to each edge it touched. */
  readonly edges?: readonly { readonly id: string; readonly change: Change }[];
}

export interface WriteUnitOptions {
  /** Write one audit row per change. */
  readonly audit: boolean;
  /** Bound on each advisory lock wait; a refusal is `WriteContentionError`. */
  readonly lockTimeoutMs: number;
}

export interface WriteUnit {
  /** Applies `ops` inside `tx`, which the caller opened (one call per transaction). */
  apply(tx: TxSql, actor: string, ops: readonly WriteOp[]): Promise<OpResult[]>;
}

/** A lock wait ran out, or a deadlock: retry the call, never part of it. */
export class WriteContentionError extends Error {
  override name = "WriteContentionError";
}

/** An op that cannot apply: an endpoint that is not there, a term outside the vocabulary. */
export class WriteRefusedError extends Error {
  override name = "WriteRefusedError";
}

const CONTENTION = new Set(["55P03", "40P01", "40001"]);

/** The advisory-lock keys an op contends on: `[namespace, name]`. */
export function lockKeysOf(op: WriteOp): [string, string][] {
  const ent = (e: EntityKey): [string, string] => [e.kind, e.slug];
  const ref = (surface: string, id: string): [string, string] => [`surface:${surface}`, id];
  switch (op.op) {
    case "upsertEntity":
    case "archiveEntity":
      return [ent(op)];
    case "addRef":
      return [ent(op.entity), ref(op.surface, op.nativeId)];
    case "relate":
      return [ent(op.source), ent(op.target)];
    case "reconcileEdges":
      return [ent(op.source), ...op.desired.map((d) => ent(d.target))];
    case "archiveRef":
      return [ref(op.surface, op.nativeId)];
    case "propose":
      return [["proposal", op.type], ...op.candidates.map(ent)];
  }
}

export function writeUnit(input: GraphSpec, options: WriteUnitOptions): WriteUnit {
  const spec = graphSpec(input);
  const v = spec.vocabulary;
  const E = table(spec, "entities");
  const R = table(spec, "relationships");
  const S = table(spec, "surface_refs");
  const A = table(spec, "audit");
  const P = table(spec, "proposals");
  if (!Number.isInteger(options.lockTimeoutMs) || options.lockTimeoutMs < 1) {
    throw new Error("writeUnit: lockTimeoutMs must be a positive integer");
  }

  const check = (op: WriteOp): void => {
    const kinds = (keys: EntityKey[]) => {
      for (const k of keys) {
        if (!v.kinds.includes(k.kind)) throw new WriteRefusedError(`unknown kind "${k.kind}"`);
        if (k.slug === "") throw new WriteRefusedError("empty slug");
      }
    };
    const edge = (t: string) => {
      if (!v.edges.includes(t)) throw new WriteRefusedError(`unknown edge type "${t}"`);
    };
    const role = (
      relType: string,
      value: string | null | undefined,
      a: EntityKey,
      b: EntityKey,
    ) => {
      const rule = v.roles[relType];
      const needed =
        rule === "required" ||
        (rule === "between-persons" && a.kind === "person" && b.kind === "person");
      if (needed && (value == null || value.trim() === "")) {
        throw new WriteRefusedError(`${relType} between ${a.kind} and ${b.kind} needs a role`);
      }
    };
    const surface = (s: string) => {
      if (!v.surfaces.includes(s)) throw new WriteRefusedError(`unknown surface "${s}"`);
    };
    switch (op.op) {
      case "upsertEntity":
      case "archiveEntity":
        kinds([op]);
        return;
      case "addRef":
        surface(op.surface);
        kinds([op.entity]);
        return;
      case "relate":
        edge(op.relType);
        role(op.relType, op.role, op.source, op.target);
        if (op.sourceRef) surface(op.sourceRef.surface);
        kinds([op.source, op.target]);
        return;
      case "reconcileEdges":
        for (const t of op.relTypes) edge(t);
        for (const d of op.desired) {
          role(d.relType, d.role, op.source, d.target);
          if (!op.relTypes.includes(d.relType)) {
            throw new WriteRefusedError(`reconcileEdges: ${d.relType} is not in relTypes`);
          }
        }
        if (op.sourceRef) surface(op.sourceRef.surface);
        kinds([op.source, ...op.desired.map((d) => d.target)]);
        return;
      case "archiveRef":
        surface(op.surface);
        return;
      case "propose":
        kinds([...op.candidates]);
    }
  };

  async function lock(tx: TxSql, ops: readonly WriteOp[]): Promise<void> {
    const unique = new Map<string, [string, string]>();
    for (const op of ops) for (const k of lockKeysOf(op)) unique.set(`${k[0]} ${k[1]}`, k);
    const ordered = [...unique.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    await tx.unsafe("SELECT set_config('lock_timeout', $1, true)", [`${options.lockTimeoutMs}ms`]);
    if (ordered.length === 0) return;
    try {
      await tx.unsafe(
        `SELECT count(pg_advisory_xact_lock(hashtext(k->>0)::int, hashtext(k->>1)::int))
           FROM jsonb_array_elements($1::text::jsonb) WITH ORDINALITY AS t(k, o)`,
        [JSON.stringify(ordered.map(([, k]) => k))],
      );
    } catch (err) {
      throw contention(err, `${ordered.length} lock keys`);
    }
  }

  async function audit(
    tx: TxSql,
    actor: string,
    action: string,
    entity: { id: string | null; kind: string | null; slug: string | null },
    undo: unknown,
    summary: string,
  ): Promise<void> {
    if (!options.audit) return;
    await tx.unsafe(
      `INSERT INTO ${A} (actor, action, entity_id, entity_kind, slug, undo_payload, diff_summary)
       VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7)`,
      [actor, action, entity.id, entity.kind, entity.slug, stableJson(undo ?? null), summary],
    );
  }

  async function entityId(tx: TxSql, key: EntityKey): Promise<string> {
    const [row] = await tx.unsafe<{ id: string }>(
      `SELECT id FROM ${E} WHERE kind = $1 AND slug = $2 AND archived_at IS NULL`,
      [key.kind, key.slug],
    );
    if (!row) throw new WriteRefusedError(`no active entity ${key.kind}/${key.slug}`);
    return row.id;
  }

  async function refId(tx: TxSql, key: RefKey | undefined): Promise<string | null> {
    if (!key) return null;
    const [row] = await tx.unsafe<{ id: string }>(
      `SELECT id FROM ${S} WHERE surface = $1 AND native_id = $2 AND archived_at IS NULL`,
      [key.surface, key.nativeId],
    );
    return row?.id ?? null;
  }

  async function relate(
    tx: TxSql,
    actor: string,
    sourceId: string,
    targetId: string,
    relType: string,
    role: string | null | undefined,
    attrs: Readonly<Record<string, unknown>> | undefined,
    sourceRefId: string | null,
  ): Promise<{ id: string; change: Change }> {
    const [cur] = await tx.unsafe<{ id: string; role: string | null; attrs: string }>(
      `SELECT id, role, attrs::text AS attrs FROM ${R}
        WHERE source_id = $1 AND target_id = $2 AND rel_type = $3 AND archived_at IS NULL`,
      [sourceId, targetId, relType],
    );
    if (!cur) {
      const [row] = await tx.unsafe<{ id: string }>(
        `INSERT INTO ${R} (source_id, target_id, rel_type, role, attrs, source_ref_id, actor)
         VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, $7) RETURNING id`,
        [sourceId, targetId, relType, role ?? null, stableJson(attrs ?? {}), sourceRefId, actor],
      );
      const id = (row as { id: string }).id;
      await audit(
        tx,
        actor,
        "relationship.create",
        { id: sourceId, kind: null, slug: null },
        { relationshipId: id },
        `${relType} created`,
      );
      return { id, change: "created" };
    }
    const prior = parseJson<Record<string, unknown>>(cur.attrs);
    const nextAttrs = { ...prior, ...(attrs ?? {}) };
    const nextRole = role === undefined ? cur.role : role;
    if (nextRole === cur.role && stableJson(nextAttrs) === stableJson(prior)) {
      return { id: cur.id, change: "unchanged" };
    }
    await tx.unsafe(`UPDATE ${R} SET role = $2, attrs = $3::text::jsonb WHERE id = $1`, [
      cur.id,
      nextRole,
      stableJson(nextAttrs),
    ]);
    await audit(
      tx,
      actor,
      "relationship.update",
      { id: sourceId, kind: null, slug: null },
      { relationshipId: cur.id, role: cur.role, attrs: prior },
      `${relType} updated`,
    );
    return { id: cur.id, change: "updated" };
  }

  async function applyOp(tx: TxSql, actor: string, op: WriteOp): Promise<OpResult> {
    switch (op.op) {
      case "upsertEntity": {
        const [cur] = await tx.unsafe<{
          id: string;
          name: string;
          description: string | null;
          body: string | null;
          attrs: string;
        }>(
          `SELECT id, name, description, body, attrs::text AS attrs FROM ${E}
            WHERE kind = $1 AND slug = $2 AND archived_at IS NULL`,
          [op.kind, op.slug],
        );
        const who = { kind: op.kind, slug: op.slug };
        if (!cur) {
          const [row] = await tx.unsafe<{ id: string }>(
            `INSERT INTO ${E} (kind, slug, name, description, body, attrs, actor)
             VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7) RETURNING id`,
            [
              op.kind,
              op.slug,
              op.name,
              op.description ?? null,
              op.body ?? null,
              stableJson(op.attrs ?? {}),
              actor,
            ],
          );
          const id = (row as { id: string }).id;
          await audit(
            tx,
            actor,
            "entity.create",
            { id, ...who },
            null,
            `created ${op.kind}/${op.slug}`,
          );
          return { op: op.op, id, change: "created" };
        }
        const prior = parseJson<Record<string, unknown>>(cur.attrs);
        const next = {
          name: op.name,
          description: op.description === undefined ? cur.description : op.description,
          body: op.body === undefined ? cur.body : op.body,
          attrs:
            op.attrsMode === "replace"
              ? { ...(op.attrs ?? {}) }
              : { ...prior, ...(op.attrs ?? {}) },
        };
        const was = { name: cur.name, description: cur.description, body: cur.body, attrs: prior };
        if (stableJson(next) === stableJson(was))
          return { op: op.op, id: cur.id, change: "unchanged" };
        await tx.unsafe(
          `UPDATE ${E} SET name = $2, description = $3, body = $4, attrs = $5::text::jsonb, actor = $6, updated_at = now()
            WHERE id = $1`,
          [cur.id, next.name, next.description, next.body, stableJson(next.attrs), actor],
        );
        const fields = (Object.keys(next) as (keyof typeof next)[]).filter(
          (k) => stableJson(next[k]) !== stableJson(was[k]),
        );
        await audit(
          tx,
          actor,
          "entity.update",
          { id: cur.id, ...who },
          was,
          `updated ${fields.join(", ")}`,
        );
        return { op: op.op, id: cur.id, change: "updated" };
      }
      case "addRef": {
        const target = await entityId(tx, op.entity);
        const [cur] = await tx.unsafe<{
          id: string;
          entity_id: string;
          url: string | null;
          content_hash: string | null;
          snapshot_as_of: string | null;
          missing_since: string | null;
        }>(
          `SELECT id, entity_id, url, content_hash, ${iso("snapshot_as_of")} AS snapshot_as_of,
                  ${iso("missing_since")} AS missing_since
             FROM ${S} WHERE surface = $1 AND native_id = $2 AND archived_at IS NULL`,
          [op.surface, op.nativeId],
        );
        const who = { id: target, kind: op.entity.kind, slug: op.entity.slug };
        const snapshot = op.snapshotAsOf == null ? null : new Date(op.snapshotAsOf).toISOString();
        if (!cur) {
          const [row] = await tx.unsafe<{ id: string }>(
            `INSERT INTO ${S} (entity_id, surface, native_id, url, content_hash, snapshot_as_of)
             VALUES ($1, $2, $3, $4, $5, $6::timestamptz) RETURNING id`,
            [target, op.surface, op.nativeId, op.url ?? null, op.contentHash ?? null, snapshot],
          );
          const id = (row as { id: string }).id;
          await audit(tx, actor, "surface_ref.create", who, null, `${op.surface} ref created`);
          return { op: op.op, id, change: "created" };
        }
        const next = {
          entity_id: target,
          url: op.url === undefined ? cur.url : op.url,
          content_hash: op.contentHash === undefined ? cur.content_hash : op.contentHash,
          snapshot_as_of: op.snapshotAsOf === undefined ? cur.snapshot_as_of : snapshot,
          missing_since: null,
        };
        const was = { ...cur, id: undefined };
        if (stableJson(next) === stableJson(was))
          return { op: op.op, id: cur.id, change: "unchanged" };
        await tx.unsafe(
          `UPDATE ${S} SET entity_id = $2, url = $3, content_hash = $4, snapshot_as_of = $5::timestamptz,
                  missing_since = NULL, ingested_at = now() WHERE id = $1`,
          [cur.id, next.entity_id, next.url, next.content_hash, next.snapshot_as_of],
        );
        await audit(tx, actor, "surface_ref.update", who, was, `${op.surface} ref updated`);
        return { op: op.op, id: cur.id, change: "updated" };
      }
      case "relate": {
        const r = await relate(
          tx,
          actor,
          await entityId(tx, op.source),
          await entityId(tx, op.target),
          op.relType,
          op.role,
          op.attrs,
          await refId(tx, op.sourceRef),
        );
        return { op: op.op, ...r };
      }
      case "reconcileEdges": {
        const sourceId = await entityId(tx, op.source);
        const sourceRefId = await refId(tx, op.sourceRef);
        const edges: { id: string; change: Change }[] = [];
        const keep = new Set<string>();
        for (const d of op.desired) {
          const r = await relate(
            tx,
            actor,
            sourceId,
            await entityId(tx, d.target),
            d.relType,
            d.role,
            undefined,
            sourceRefId,
          );
          keep.add(r.id);
          edges.push(r);
        }
        const active = await tx.unsafe<{
          id: string;
          target_id: string;
          rel_type: string;
          role: string | null;
          attrs: string;
        }>(
          `SELECT id, target_id, rel_type, role, attrs::text AS attrs FROM ${R}
            WHERE source_id = $1 AND archived_at IS NULL
              AND rel_type IN (SELECT jsonb_array_elements_text($2::text::jsonb))
            ORDER BY id`,
          [sourceId, JSON.stringify(op.relTypes)],
        );
        const who = { id: sourceId, kind: op.source.kind, slug: op.source.slug };
        for (const row of active) {
          if (keep.has(row.id)) continue;
          const undo = { ...row, attrs: parseJson(row.attrs) };
          if (op.policy === "delete") {
            await tx.unsafe(`DELETE FROM ${R} WHERE id = $1`, [row.id]);
            await audit(tx, actor, "relationship.delete", who, undo, `${row.rel_type} deleted`);
            edges.push({ id: row.id, change: "deleted" });
          } else {
            await tx.unsafe(`UPDATE ${R} SET archived_at = now() WHERE id = $1`, [row.id]);
            await audit(tx, actor, "relationship.archive", who, undo, `${row.rel_type} archived`);
            edges.push({ id: row.id, change: "archived" });
          }
        }
        const changed = edges.some((e) => e.change !== "unchanged");
        return { op: op.op, id: sourceId, change: changed ? "updated" : "unchanged", edges };
      }
      case "archiveEntity": {
        const [row] = await tx.unsafe<{ id: string }>(
          `UPDATE ${E} SET archived_at = now(), actor = $3, updated_at = now()
            WHERE kind = $1 AND slug = $2 AND archived_at IS NULL RETURNING id`,
          [op.kind, op.slug, actor],
        );
        if (!row) return { op: op.op, id: null, change: "unchanged" };
        await audit(
          tx,
          actor,
          "entity.archive",
          { id: row.id, kind: op.kind, slug: op.slug },
          null,
          withReason("archived", op.reason),
        );
        return { op: op.op, id: row.id, change: "archived" };
      }
      case "archiveRef": {
        const [row] = await tx.unsafe<{ id: string; entity_id: string }>(
          `UPDATE ${S} SET archived_at = now() WHERE surface = $1 AND native_id = $2 AND archived_at IS NULL
           RETURNING id, entity_id`,
          [op.surface, op.nativeId],
        );
        if (!row) return { op: op.op, id: null, change: "unchanged" };
        await audit(
          tx,
          actor,
          "surface_ref.archive",
          { id: row.entity_id, kind: null, slug: null },
          { refId: row.id },
          withReason(`${op.surface} ref archived`, op.reason),
        );
        return { op: op.op, id: row.id, change: "archived" };
      }
      case "propose": {
        const candidates = op.candidates.map((c) => ({ kind: c.kind, slug: c.slug }));
        const [open] = await tx.unsafe<{ id: string }>(
          `SELECT id FROM ${P} WHERE type = $1 AND status = 'open' AND candidates = $2::text::jsonb`,
          [op.type, stableJson(candidates)],
        );
        if (open) return { op: op.op, id: open.id, change: "unchanged" };
        const [row] = await tx.unsafe<{ id: string }>(
          `INSERT INTO ${P} (type, summary, evidence, candidates, actor) VALUES ($1, $2, $3, $4::text::jsonb, $5) RETURNING id`,
          [op.type, op.summary, op.evidence, stableJson(candidates), actor],
        );
        const id = (row as { id: string }).id;
        await audit(
          tx,
          actor,
          "proposal.create",
          { id: null, kind: null, slug: null },
          { proposalId: id },
          `${op.type} proposed`,
        );
        return { op: op.op, id, change: "created" };
      }
    }
  }

  return {
    async apply(tx, actor, ops) {
      if (actor.trim() === "") throw new WriteRefusedError("actor is required");
      for (const op of ops) check(op);
      await lock(tx, ops);
      const results: OpResult[] = [];
      for (const op of ops) {
        try {
          results.push(await applyOp(tx, actor, op));
        } catch (err) {
          throw contention(err, op.op);
        }
      }
      return results;
    },
  };
}

function withReason(summary: string, reason: string | undefined): string {
  return reason ? `${summary} (${reason})` : summary;
}

function contention(err: unknown, what: string): unknown {
  const code = pgCode(err);
  if (code !== undefined && CONTENTION.has(code)) {
    return new WriteContentionError(`write unit: contention on ${what} (${code})`, { cause: err });
  }
  return err;
}
