// The write unit against a real database, on every transactor kind: what an
// op writes, what it leaves alone, what the audit row carries, and what a
// second writer sees.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TxSql } from "../db/index.ts";
import { openSecond, openTestTransactor } from "../db/transactor.pg-support.ts";
import {
  acquireLocks,
  acyclicRule,
  type CoreOp,
  contentionCode,
  defineVocabulary,
  type Extension,
  edgeReaches,
  graphSchemaSql,
  graphSpec,
  type LockKey,
  type OpResult,
  sortLockKeys,
  stableJson,
  WriteContentionError,
  type WriteOp,
  WriteRefusedError,
  type WriteUnit,
  writeUnit,
} from "./index.ts";

const db = openTestTransactor();
const tx = db.transactor;
const sc = `write_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const spec = graphSpec({
  schema: sc,
  vocabulary: defineVocabulary({ kinds: [], surfaces: ["notes", "chat"] }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
});
const T = (t: string) => `"${sc}".${t}`;
const ACTOR = "test-writer";

const base = { audit: true, lockTimeoutMs: 2_000 } as const;
const w = writeUnit(spec, base);

const run = (ops: readonly WriteOp[], unit: WriteUnit = w, actor = ACTOR): Promise<OpResult[]> =>
  tx.begin((t: TxSql) => unit.apply(t, actor, ops));
const one = async (op: WriteOp, unit: WriteUnit = w, actor = ACTOR): Promise<OpResult> => {
  const [r] = await run([op], unit, actor);
  if (!r) throw new Error("no result");
  return r;
};
const rows = <R>(text: string, params: readonly (string | number | null)[] = []): Promise<R[]> =>
  tx.sql.unsafe<R>(text, [...params]) as Promise<R[]>;

interface Audit {
  actor: string;
  action: string;
  entity_id: string | null;
  entity_kind: string | null;
  slug: string | null;
  undo: string | null;
  diff_summary: string | null;
}
/** Audit rows written since `mark`, oldest first; the undo payload as stable JSON text. */
const auditsSince = async (mark: number): Promise<Audit[]> =>
  rows<Audit>(
    `SELECT actor, action, entity_id, entity_kind, slug, undo_payload::text AS undo, diff_summary
       FROM ${T("audit")} ORDER BY created_at, id OFFSET $1`,
    [mark],
  );
const auditCount = async (): Promise<number> =>
  Number((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${T("audit")}`))[0]?.n);
const undoOf = (a: Audit | undefined): unknown => (a?.undo == null ? null : JSON.parse(a.undo));

let n = 0;
const slug = (label: string) => `${label}-${++n}`;
const person = (s: string, extra: Partial<Extract<CoreOp, { op: "upsertEntity" }>> = {}) =>
  ({ op: "upsertEntity", kind: "person", slug: s, name: s, ...extra }) as const;
const key = (kind: string, s: string) => ({ kind, slug: s });

beforeAll(async () => {
  await tx.sql.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
  await tx.begin(async (t: TxSql) => {
    await t.unsafe(`CREATE SCHEMA "${sc}"`);
    for (const statement of graphSchemaSql(spec).split(/;\s*\n/)) {
      if (statement.trim()) await t.unsafe(statement);
    }
  });
});

afterAll(async () => {
  await tx.sql.unsafe(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`);
  await db.close();
});

describe("entities", () => {
  test("create, then an identical op writes nothing; touch writes and audits anyway", async () => {
    const s = slug("ada");
    const mark = await auditCount();
    const created = await one(person(s, { description: "first", attrs: { a: 1 } }));
    expect(created.change).toBe("created");
    const same = await one(person(s, { description: "first", attrs: { a: 1 } }));
    expect(same).toEqual({ op: "upsertEntity", id: created.id, change: "unchanged" });
    const [before] = await rows<{ u: string }>(
      `SELECT updated_at::text AS u FROM ${T("entities")} WHERE id = $1::uuid`,
      [created.id],
    );
    const touched = await one(person(s, { touch: true }));
    expect(touched.change).toBe("touched");
    const [after] = await rows<{ u: string }>(
      `SELECT updated_at::text AS u FROM ${T("entities")} WHERE id = $1::uuid`,
      [created.id],
    );
    expect(after?.u).not.toBe(before?.u);

    const audits = await auditsSince(mark);
    expect(audits.map((a) => [a.action, a.diff_summary])).toEqual([
      ["entity.create", `created person/${s}`],
      ["entity.update", "no field changes"],
    ]);
    expect(undoOf(audits[0])).toEqual({ entityId: created.id, prior: null });
    expect(audits[0]).toMatchObject({ actor: ACTOR, entity_kind: "person", slug: s });
  });

  test("an update audits only the fields it changed, and keeps the creating actor", async () => {
    const s = slug("grace");
    const created = await one(person(s, { description: "old", body: "old body" }));
    const mark = await auditCount();
    const updated = await one(
      person(s, { name: "Grace", description: "new", body: "new body" }),
      w,
      "someone-else",
    );
    expect(updated.change).toBe("updated");
    const [audit] = await auditsSince(mark);
    expect(audit?.actor).toBe("someone-else");
    expect(audit?.diff_summary).toBe("updated name, description, body");
    expect(undoOf(audit)).toEqual({
      entityId: created.id,
      prior: { name: s, description: "old", attrs: {}, body: "old body" },
    });
    const [row] = await rows<{ actor: string; name: string; description: string; body: string }>(
      `SELECT actor, name, description, body FROM ${T("entities")} WHERE id = $1::uuid`,
      [created.id],
    );
    expect(row).toEqual({ actor: ACTOR, name: "Grace", description: "new", body: "new body" });

    // undefined keeps, null clears.
    await one(person(s, { name: "Grace", description: null }));
    const [cleared] = await rows<{ description: string | null; body: string | null }>(
      `SELECT description, body FROM ${T("entities")} WHERE id = $1::uuid`,
      [created.id],
    );
    expect(cleared).toEqual({ description: null, body: "new body" });
  });

  test("attrs merge in the database: unset first, then the patch; replace drops the rest", async () => {
    const s = slug("attrs");
    const created = await one(person(s, { attrs: { keep: 1, drop: 2, both: "old" } }));
    const attrs = async () =>
      JSON.parse(
        (
          await rows<{ a: string }>(
            `SELECT attrs::text AS a FROM ${T("entities")} WHERE id = $1::uuid`,
            [created.id],
          )
        )[0]?.a ?? "null",
      );
    await one(person(s, { attrs: { both: "new", added: true }, attrsUnset: ["drop", "both"] }));
    expect(await attrs()).toEqual({ keep: 1, both: "new", added: true });
    // Naming a key that is not there is not a change.
    expect((await one(person(s, { attrsUnset: ["never-there"] }))).change).toBe("unchanged");
    expect((await one(person(s, { attrs: { keep: 1 } }))).change).toBe("unchanged");
    await one(person(s, { attrs: { only: 1 }, attrsMode: "replace" }));
    expect(await attrs()).toEqual({ only: 1 });

    await expect(
      run([person(s, { attrs: {}, attrsMode: "replace", attrsUnset: ["only"] })]),
    ).rejects.toBeInstanceOf(WriteRefusedError);
    await expect(run([person(s, { attrs: { aliases: "not-a-list" } })])).rejects.toThrow(
      /attrs\.aliases must be an array of strings/,
    );
  });

  test("updateEntity needs an active row, and a refusal names the app's own label", async () => {
    const labelled = writeUnit(spec, { ...base, labels: { updateEntity: "updateContent" } });
    await expect(
      run([{ op: "updateEntity", kind: "person", slug: "nobody", body: "x" }], labelled),
    ).rejects.toThrow(/^updateContent: no active person with slug "nobody"/);
    const s = slug("upd");
    await one(person(s));
    const r = await one({ op: "updateEntity", kind: "person", slug: s, body: "text" });
    expect(r.change).toBe("updated");
  });

  test("a changed body's audit row carries the prior body, or the app's reverse patch", async () => {
    const s = slug("body");
    const created = await one(person(s, { body: "one" }));
    const patched = writeUnit(spec, {
      ...base,
      bodyPatch: (label, prior, next) => `${label}|${prior}<-${next}`,
    });
    const mark = await auditCount();
    await one(person(s, { body: "two" }), patched);
    const [audit] = await auditsSince(mark);
    expect(undoOf(audit)).toEqual({
      entityId: created.id,
      prior: { name: s, description: null, attrs: {} },
      bodyPatch: `person/${s}|one<-two`,
    });
  });

  test("archive frees the slug; unarchive names the row by id and refuses a taken slug", async () => {
    const s = slug("arch");
    const first = await one(person(s));
    const mark = await auditCount();
    const archived = await one({ op: "archiveEntity", kind: "person", slug: s, reason: "gone" });
    expect(archived).toEqual({ op: "archiveEntity", id: first.id, change: "archived" });
    expect((await one({ op: "archiveEntity", kind: "person", slug: s })).change).toBe("unchanged");
    const [audit] = await auditsSince(mark);
    expect(audit?.diff_summary).toBe(`archived person/${s} (gone)`);

    const back = await one({
      op: "unarchiveEntity",
      kind: "person",
      slug: s,
      id: String(first.id),
    });
    expect(back.change).toBe("unarchived");
    await expect(
      run([{ op: "unarchiveEntity", kind: "person", slug: s, id: String(first.id) }]),
    ).rejects.toThrow(/is not archived/);

    await one({ op: "archiveEntity", kind: "person", slug: s });
    const second = await one(person(s));
    expect(second.id).not.toBe(first.id);
    await expect(
      run([{ op: "unarchiveEntity", kind: "person", slug: s, id: String(first.id) }]),
    ).rejects.toThrow(/already held by an ACTIVE entity/);
    await expect(
      run([{ op: "unarchiveEntity", kind: "org", slug: s, id: String(first.id) }]),
    ).rejects.toThrow(/outside the lock it holds/);

    // A caller holding the old id does not archive the row that took the slug.
    const stale = await one({
      op: "archiveEntity",
      kind: "person",
      slug: s,
      id: String(first.id),
    });
    expect(stale).toEqual({ op: "archiveEntity", id: second.id, change: "unchanged" });
  });

  test("a term outside the vocabulary is refused before anything is written", async () => {
    const s = slug("whole");
    await expect(
      run([person(s), { op: "upsertEntity", kind: "spaceship", slug: "x", name: "X" }]),
    ).rejects.toBeInstanceOf(WriteRefusedError);
    expect(await rows(`SELECT 1 FROM ${T("entities")} WHERE slug = $1`, [s])).toEqual([]);
  });
});

describe("surface refs", () => {
  test("create, unchanged, touch, and a repoint that reports where the ref was", async () => {
    const a = slug("ref-a");
    const b = slug("ref-b");
    const [ea, eb] = await run([person(a), person(b)]);
    const ref = {
      op: "addRef",
      entity: key("person", a),
      surface: "notes",
      nativeId: `n/${a}`,
      url: "https://example.test/a",
      contentHash: "h1",
      snapshotAsOf: "2026-01-02T03:04:05.000Z",
    } as const;
    const mark = await auditCount();
    const created = await one(ref);
    expect(created.change).toBe("created");
    const ingested = async () =>
      (
        await rows<{ t: string }>(
          `SELECT ingested_at::text AS t FROM ${T("surface_refs")} WHERE id = $1::uuid`,
          [created.id],
        )
      )[0]?.t;
    const stamp = await ingested();
    expect(await one(ref)).toEqual({ op: "addRef", id: created.id, change: "unchanged" });
    expect(await ingested()).toBe(stamp);
    expect((await one({ ...ref, touch: true })).change).toBe("touched");
    expect(await ingested()).not.toBe(stamp);
    expect((await one({ ...ref, contentHash: "h2" })).change).toBe("updated");

    const moved = await one({ ...ref, entity: key("person", b), contentHash: "h2" });
    expect(moved).toEqual({
      op: "addRef",
      id: created.id,
      change: "updated",
      repointedFrom: String(ea?.id),
    });
    const audits = await auditsSince(mark);
    expect(audits.map((x) => x.action)).toEqual([
      "surface_ref.create",
      "surface_ref.update",
      "surface_ref.update",
      "surface_ref.update",
    ]);
    const last = audits.at(-1);
    expect(last).toMatchObject({ entity_id: String(eb?.id), slug: b });
    expect(last?.diff_summary).toBe(`notes:n/${a} re-ingested`);
    expect(undoOf(last)).toEqual({
      surfaceRefId: created.id,
      prior: {
        entityId: ea?.id,
        url: "https://example.test/a",
        snapshotAsOf: "2026-01-02T03:04:05.000Z",
        contentHash: "h2",
      },
    });
  });

  test("a ref seen again is no longer missing", async () => {
    const a = slug("missing");
    await one(person(a));
    const ref = { op: "addRef", entity: key("person", a), surface: "chat", nativeId: a } as const;
    const created = await one(ref);
    await tx.sql.unsafe(
      `UPDATE ${T("surface_refs")} SET missing_since = now() WHERE id = $1::uuid`,
      [String(created.id)],
    );
    expect((await one(ref)).change).toBe("updated");
    const [row] = await rows<{ m: string | null }>(
      `SELECT missing_since::text AS m FROM ${T("surface_refs")} WHERE id = $1::uuid`,
      [created.id],
    );
    expect(row?.m).toBeNull();
  });

  test("archiveRef un-pairs, and archiveEntity can wait for the last ref", async () => {
    const a = slug("held");
    const entity = await one(person(a));
    const ref = { op: "addRef", entity: key("person", a), surface: "notes", nativeId: a } as const;
    await one(ref);
    const guarded = {
      op: "archiveEntity",
      kind: "person",
      slug: a,
      unlessActiveRefs: true,
    } as const;
    expect(await one(guarded)).toEqual({ op: "archiveEntity", id: entity.id, change: "unchanged" });

    const mark = await auditCount();
    // Both in one call: the ref goes first, so the entity is free to follow.
    const [gone, then] = await run([
      { op: "archiveRef", surface: "notes", nativeId: a, reason: "dropped" },
      guarded,
    ]);
    expect([gone?.change, then?.change]).toEqual(["archived", "archived"]);
    const [audit] = await auditsSince(mark);
    expect(audit?.diff_summary).toBe(`un-paired notes:${a} from person/${a} (dropped)`);
    expect(await one({ op: "archiveRef", surface: "notes", nativeId: a })).toEqual({
      op: "archiveRef",
      id: null,
      change: "unchanged",
    });
    await expect(
      run([{ op: "addRef", entity: key("person", a), surface: "fax", nativeId: "1" }]),
    ).rejects.toThrow(/unknown surface "fax"/);
  });
});

describe("edges", () => {
  test("relate creates once, updates a role, and archiveEdge retires it", async () => {
    const p = slug("emp");
    const o = slug("org");
    await run([person(p), { op: "upsertEntity", kind: "org", slug: o, name: o }]);
    const edge = {
      op: "relate",
      source: key("person", p),
      target: key("org", o),
      relType: "AFFILIATED_WITH",
      role: "employee",
    } as const;
    const mark = await auditCount();
    const created = await one(edge);
    expect(created.change).toBe("created");
    expect(await one(edge)).toEqual({ op: "relate", id: created.id, change: "unchanged" });
    expect((await one({ ...edge, role: "founder" })).change).toBe("updated");
    // ponytail: a blank AFFILIATED_WITH role is now stored verbatim, as on every optional edge; pin or refuse it when an app mapping first writes an empty role
    // A role the op does not state keeps the stored one.
    const { role: _role, ...roleless } = edge;
    expect((await one({ ...roleless, attrs: { since: 2020 } })).change).toBe("updated");
    expect((await one({ ...roleless, attrs: { since: 2020, gone: undefined } })).change).toBe(
      "unchanged",
    );
    const [stored] = await rows<{ role: string; attrs: string }>(
      `SELECT role, attrs::text AS attrs FROM ${T("relationships")} WHERE id = $1::uuid`,
      [created.id],
    );
    expect(stored?.role).toBe("founder");
    expect(JSON.parse(stored?.attrs ?? "null")).toEqual({ since: 2020 });

    const archive = { op: "archiveEdge", source: edge.source, target: edge.target } as const;
    const archived = await one({ ...archive, relType: "AFFILIATED_WITH" });
    expect(archived).toEqual({ op: "archiveEdge", id: created.id, change: "archived" });
    expect((await one({ ...archive, relType: "AFFILIATED_WITH" })).change).toBe("unchanged");
    // The archived row does not hold the triple: relating again makes a new edge.
    const again = await one(edge);
    expect(again.change).toBe("created");
    expect(again.id).not.toBe(created.id);
    const audits = await auditsSince(mark);
    expect(audits.map((a) => a.action)).toEqual([
      "relationship.create",
      "relationship.update",
      "relationship.update",
      "relationship.archive",
      "relationship.create",
    ]);
    expect(undoOf(audits[1])).toEqual({
      relationshipId: created.id,
      prior: { role: "employee", attrs: {} },
    });
    expect(undoOf(audits[3])).toMatchObject({
      relationshipId: created.id,
      relType: "AFFILIATED_WITH",
      prior: { archivedAt: null, role: "founder", attrs: { since: 2020 } },
    });
    await expect(run([{ ...edge, source: key("person", "nobody-here") }])).rejects.toThrow(
      /^relate source: no active person/,
    );
    // AFFILIATED_WITH's role is optional: a source can state the tie alone.
    const lone = slug("lone");
    await one(person(lone));
    expect((await one({ ...roleless, source: key("person", lone) })).change).toBe("created");
    // On the create path the role rule has nothing stored to fall back on.
    const kin = slug("kin");
    await one(person(kin));
    await expect(
      run([
        {
          op: "relate",
          source: key("person", lone),
          target: key("person", kin),
          relType: "RELATED_TO",
        },
      ]),
    ).rejects.toThrow(/needs a role/);
    // A stated blank is refused where the rule asks for a role.
    await expect(
      run([
        {
          op: "relate",
          source: key("person", lone),
          target: key("person", kin),
          relType: "RELATED_TO",
          role: " ",
        },
      ]),
    ).rejects.toThrow(/needs a role/);
  });

  test("an edge rule sees both endpoints and refuses a cycle; without a rule the edge lands", async () => {
    const [a, b, c] = [slug("pa"), slug("pb"), slug("pc")];
    const project = (s: string) =>
      ({ op: "upsertEntity", kind: "project", slug: s, name: s }) as const;
    const child = (from: string, to: string) =>
      ({
        op: "relate",
        source: key("project", from),
        target: key("project", to),
        relType: "CHILD_OF",
      }) as const;
    const ruled = writeUnit(spec, {
      ...base,
      edgeRules: { CHILD_OF: acyclicRule(spec, "CHILD_OF") },
    });
    await run([project(a), project(b), project(c), child(a, b), child(b, c)], ruled);
    await expect(run([child(c, a)], ruled)).rejects.toThrow(/CHILD_OF cycle/);
    await expect(run([child(a, a)], ruled)).rejects.toThrow(/cannot be CHILD_OF itself/);
    expect(ruled.keysOf(child(c, a))).toContainEqual(["rel:CHILD_OF", "all"]);
    expect(w.keysOf(child(c, a))).not.toContainEqual(["rel:CHILD_OF", "all"]);

    const ids = await rows<{ id: string; slug: string }>(
      `SELECT id, slug FROM ${T("entities")} WHERE slug IN ($1, $2)`,
      [a, c],
    );
    const idOf = (s: string) => String(ids.find((r) => r.slug === s)?.id);
    expect(await edgeReaches(tx.sql, spec, "CHILD_OF", idOf(a), idOf(c))).toBe(true);
    expect(await edgeReaches(tx.sql, spec, "CHILD_OF", idOf(c), idOf(a))).toBe(false);
    // The rule is the app's choice: the bare unit writes the closing edge.
    expect((await one(child(c, a))).change).toBe("created");
  });

  test("reconcileEdges makes the active set equal the desired one, by policy", async () => {
    const doc = slug("doc");
    const [x, y, z] = [slug("x"), slug("y"), slug("z")];
    await run([
      { op: "upsertEntity", kind: "artifact", slug: doc, name: doc },
      person(x),
      person(y),
      person(z),
    ]);
    const about = (...targets: string[]) =>
      ({
        op: "reconcileEdges",
        source: key("artifact", doc),
        relTypes: ["ABOUT"],
        desired: targets.map((t) => ({ target: key("person", t), relType: "ABOUT" })),
        policy: "archive",
      }) as const;
    const first = await one(about(x, y));
    expect(first.edges?.map((e) => e.change)).toEqual(["created", "created"]);
    expect((await one(about(x, y))).change).toBe("unchanged");

    const mark = await auditCount();
    const second = await one(about(y, z));
    expect(second.change).toBe("updated");
    expect(second.edges?.map((e) => e.change).sort()).toEqual(["archived", "created", "unchanged"]);
    expect((await auditsSince(mark)).map((a) => a.action).sort()).toEqual([
      "relationship.archive",
      "relationship.create",
    ]);

    await one({ ...about(z), policy: "delete" });
    const left = await rows<{ archived: boolean }>(
      `SELECT r.archived_at IS NOT NULL AS archived FROM ${T("relationships")} r
         JOIN ${T("entities")} e ON e.id = r.source_id WHERE e.slug = $1 ORDER BY 1`,
      [doc],
    );
    // x archived earlier stays as history; y was deleted; z is live.
    expect(left.map((r) => r.archived)).toEqual([false, true]);

    await expect(run([about(x, x)])).rejects.toThrow(/is desired twice/);
  });

  test("reconcileEdges retires before it relates, leaves other edge types alone, and a delete's undo carries the row", async () => {
    const [child, p1, p2, owner] = [slug("kid"), slug("p1"), slug("p2"), slug("own")];
    const project = (s: string) =>
      ({ op: "upsertEntity", kind: "project", slug: s, name: s }) as const;
    // One parent at a time: a rule that reads the source's other edges.
    const oneParent = writeUnit(spec, {
      ...base,
      edgeRules: {
        CHILD_OF: {
          async check(t, { source }) {
            const [held] = await t.unsafe<{ id: string }>(
              `SELECT id FROM ${T("relationships")}
                WHERE source_id = $1::uuid AND rel_type = 'CHILD_OF' AND archived_at IS NULL`,
              [source.id],
            );
            if (held) throw new WriteRefusedError("already has a parent");
          },
        },
      },
    });
    const parent = (to: string, policy: "archive" | "delete") =>
      ({
        op: "reconcileEdges",
        source: key("project", child),
        relTypes: ["CHILD_OF"],
        desired: [{ target: key("project", to), relType: "CHILD_OF" }],
        policy,
        sourceRef: { surface: "notes", nativeId: child },
      }) as const;
    await run(
      [
        project(child),
        project(p1),
        project(p2),
        person(owner),
        { op: "addRef", entity: key("project", child), surface: "notes", nativeId: child },
        {
          op: "relate",
          source: key("project", child),
          target: key("person", owner),
          relType: "OWNED_BY",
        },
        parent(p1, "delete"),
      ],
      oneParent,
    );
    const [first] = await rows<{ id: string; ref: string | null; created_at: string }>(
      `SELECT r.id, r.source_ref_id AS ref,
              to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
         FROM ${T("relationships")} r WHERE r.rel_type = 'CHILD_OF'
          AND r.source_id = (SELECT id FROM ${T("entities")} WHERE slug = $1)`,
      [child],
    );
    expect(first?.ref).not.toBeNull();

    const mark = await auditCount();
    const moved = await one(parent(p2, "delete"), oneParent, "mover");
    expect(moved.edges?.map((e) => e.change)).toEqual(["deleted", "created"]);
    // Again, unchanged: the rule is not asked about the edge already there.
    expect((await one(parent(p2, "delete"), oneParent)).change).toBe("unchanged");
    const audits = await auditsSince(mark);
    expect(audits.map((a) => a.action)).toEqual(["relationship.delete", "relationship.create"]);
    expect(undoOf(audits[0])).toMatchObject({
      relationshipId: first?.id,
      relType: "CHILD_OF",
      prior: {
        archivedAt: null,
        role: null,
        attrs: {},
        sourceRefId: first?.ref,
        actor: ACTOR,
        createdAt: first?.created_at,
      },
    });
    // The OWNED_BY edge is outside relTypes and still there.
    const left = await rows<{ rel_type: string }>(
      `SELECT rel_type FROM ${T("relationships")}
        WHERE source_id = (SELECT id FROM ${T("entities")} WHERE slug = $1) ORDER BY 1`,
      [child],
    );
    expect(left.map((r) => r.rel_type)).toEqual(["CHILD_OF", "OWNED_BY"]);

    await expect(
      run([{ ...parent(p1, "archive"), sourceRef: { surface: "notes", nativeId: "never-added" } }]),
    ).rejects.toThrow(/sourceRef notes:never-added is not an active ref/);
    await expect(
      run([
        {
          ...parent(p1, "archive"),
          desired: [{ target: key("person", owner), relType: "OWNED_BY" }],
        },
      ]),
    ).rejects.toThrow(/OWNED_BY is not in relTypes/);
    expect(() =>
      writeUnit(spec, { ...base, edgeRules: { NOPE: { check: async () => {} } } }),
    ).toThrow(/not an edge type/);
  });
});

describe("proposals and extensions", () => {
  test("the same question in another order is the same open proposal", async () => {
    const [a, b] = [slug("dup-a"), slug("dup-b")];
    await run([person(a), person(b)]);
    const ask = (...c: string[]) =>
      ({
        op: "propose",
        type: "merge",
        summary: "same person?",
        evidence: "names match",
        candidates: c.map((s) => key("person", s)),
      }) as const;
    const first = await one(ask(a, b));
    expect(first.change).toBe("created");
    expect(await one(ask(b, a))).toEqual({ op: "propose", id: first.id, change: "unchanged" });
    const [stored] = await rows<{ c: string }>(
      `SELECT candidates::text AS c FROM ${T("proposals")} WHERE id = $1::uuid`,
      [first.id],
    );
    expect(JSON.parse(stored?.c ?? "null")).toEqual([key("person", a), key("person", b)]);
    const mark = await auditCount();
    const other = await one({ ...ask(a, b), type: "split" });
    expect(other.change).toBe("created");
    const [audit] = await auditsSince(mark);
    expect(audit).toMatchObject({ action: "proposal.create", entity_id: null });
    expect(undoOf(audit)).toEqual({ proposalId: other.id, prior: null });
    // A decided proposal no longer answers the question.
    await tx.sql.unsafe(`UPDATE ${T("proposals")} SET status = 'rejected' WHERE id = $1::uuid`, [
      String(first.id),
    ]);
    expect((await one(ask(a, b))).change).toBe("created");
  });

  test("an extension writes under the call's locks and audit sink, and only under its own keys", async () => {
    const note: Extension<{ slug: string; other?: string }, string> = {
      keys: (input) => [["person", input.slug]],
      check(input) {
        if (input.slug === "") throw new WriteRefusedError("note: empty slug");
      },
      async apply(ctx, input) {
        const entity = await ctx.mustEntity(key("person", input.slug), "note");
        await ctx.run({
          op: "updateEntity",
          kind: "person",
          slug: input.other ?? input.slug,
          description: "noted",
        });
        await ctx.audit({ action: "note.add", entityId: entity.id, summary: `by ${ctx.actor}` });
        return entity.id;
      },
    };
    const unit = writeUnit(spec, { ...base, extensions: { note } });
    const [a, b] = [slug("ext-a"), slug("ext-b")];
    const [ea] = await run([person(a), person(b)]);
    const mark = await auditCount();
    const r = await one({ op: "extension", name: "note", input: { slug: a } }, unit);
    expect(r).toEqual({ op: "extension", id: null, change: "applied", value: ea?.id });
    expect((await auditsSince(mark)).map((x) => [x.action, x.diff_summary])).toEqual([
      ["entity.update", "updated description"],
      ["note.add", `by ${ACTOR}`],
    ]);

    // The inner op names a key the extension never declared: refused, and the
    // whole call with it.
    await expect(
      run([{ op: "extension", name: "note", input: { slug: a, other: b } }], unit),
    ).rejects.toBeInstanceOf(WriteRefusedError);
    await expect(
      run([{ op: "extension", name: "note", input: { slug: "" } }], unit),
    ).rejects.toThrow("note: empty slug");
    await expect(run([{ op: "extension", name: "nope", input: {} }], unit)).rejects.toThrow(
      /unknown extension op "nope"/,
    );
  });

  test("an extension's many audit rows land in order in one statement, and its reads need its keys", async () => {
    const a = slug("many");
    const [ea] = await run([person(a)]);
    const many: Extension<{ slug: string; peek?: string }, number> = {
      keys: (input) => [["person", input.slug]],
      async apply(ctx, input) {
        if (input.peek) await ctx.entity(key("person", input.peek));
        await ctx.audits([]);
        await ctx.audits([
          { action: "x.one", entityId: String(ea?.id), entityKind: "person", slug: input.slug },
          { action: "x.two", entityId: null, undo: { nested: { b: 1, a: [1, { d: 1, c: 2 }] } } },
          { action: "x.three", entityId: null, summary: "third" },
        ]);
        return 3;
      },
    };
    const unit = writeUnit(spec, { ...base, extensions: { many } });
    const mark = await auditCount();
    await one({ op: "extension", name: "many", input: { slug: a } }, unit);
    const audits = await auditsSince(mark);
    expect(audits.map((x) => [x.action, x.entity_id, x.undo, x.diff_summary])).toEqual([
      ["x.one", String(ea?.id), null, null],
      ["x.two", null, '{"nested": {"a": [1, {"c": 2, "d": 1}], "b": 1}}', null],
      ["x.three", null, null, "third"],
    ]);
    expect(audits.every((x) => x.actor === ACTOR)).toBe(true);

    await expect(
      run([{ op: "extension", name: "many", input: { slug: a, peek: "someone-else" } }], unit),
    ).rejects.toThrow(/a key it did not declare — the read would run without its lock/);
    const quiet = writeUnit(spec, { audit: false, lockTimeoutMs: 2_000, extensions: { many } });
    const before = await auditCount();
    await one({ op: "extension", name: "many", input: { slug: a } }, quiet);
    expect(await auditCount()).toBe(before);
  });

  test("contention raised inside an op is WriteContentionError; any other database error comes through", async () => {
    const failing: Extension<{ code: string }, never> = {
      keys: () => [["test", "failing"]],
      apply(_ctx, input) {
        throw Object.assign(new Error("driver text"), { code: input.code });
      },
    };
    const unit = writeUnit(spec, { ...base, extensions: { failing } });
    for (const code of ["40P01", "40001", "55P03"]) {
      const attempt = run([{ op: "extension", name: "failing", input: { code } }], unit);
      await expect(attempt).rejects.toBeInstanceOf(WriteContentionError);
      await expect(attempt).rejects.toMatchObject({ sqlState: code });
    }
    const other = run([{ op: "extension", name: "failing", input: { code: "23503" } }], unit);
    await expect(other).rejects.toThrow("driver text");
    await expect(other).rejects.not.toBeInstanceOf(WriteContentionError);
    expect(contentionCode({ code: "40P01" })).toBe("40P01");
    expect(contentionCode({ code: "23505" })).toBeUndefined();
  });
});

describe("locks and transactions", () => {
  test("keys are deduplicated and sorted the same way from any order", () => {
    const keys = [
      ["person", "b"],
      ["org", "z"],
      ["person", "a"],
      ["person", "b"],
    ] as const;
    const sorted = sortLockKeys(keys);
    expect(sorted).toEqual([
      ["org", "z"],
      ["person", "a"],
      ["person", "b"],
    ]);
    expect(sortLockKeys([...keys].reverse())).toEqual(sorted);
    // Two keys that read the same as text are still two locks.
    expect(
      sortLockKeys([
        ["a b", "c"],
        ["a", "b c"],
      ]),
    ).toHaveLength(2);
    // A missing part would reach the database as NULL and lock nothing.
    expect(() => sortLockKeys([["ledger", undefined as unknown as string]])).toThrow(
      WriteRefusedError,
    );
    expect(stableJson({ b: 1, a: { d: 1, c: [2, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[2,{"y":2,"z":1}],"d":1},"b":1}',
    );
  });

  test("every op names every key it reads or writes under", async () => {
    const e = key("person", "a");
    const o = key("org", "o");
    const ref = { surface: "notes", nativeId: "n1" };
    const E: LockKey = ["person", "a"];
    const O: LockKey = ["org", "o"];
    const N: LockKey = ["surface:notes", "n1"];
    const table: [WriteOp, LockKey[]][] = [
      [person("a"), [E]],
      [{ op: "updateEntity", ...e }, [E]],
      [{ op: "archiveEntity", ...e }, [E]],
      [{ op: "unarchiveEntity", ...e, id: "00000000-0000-4000-8000-000000000000" }, [E]],
      [{ op: "addRef", entity: e, ...ref }, [E, N]],
      [{ op: "relate", source: e, target: o, relType: "OWNED_BY", sourceRef: ref }, [E, O, N]],
      [{ op: "archiveEdge", source: e, target: o, relType: "OWNED_BY" }, [E, O]],
      [
        {
          op: "reconcileEdges",
          source: e,
          relTypes: ["OWNED_BY"],
          desired: [{ target: o, relType: "OWNED_BY" }],
          policy: "archive",
          sourceRef: ref,
        },
        [E, O, N],
      ],
      // The slot only: the owner is whatever the read returns.
      [{ op: "archiveRef", ...ref }, [N]],
      [
        { op: "propose", type: "merge", summary: "s", evidence: "e", candidates: [e, o] },
        [["proposal", "merge"], E, O],
      ],
    ];
    for (const [op, keys] of table) expect(w.keysOf(op)).toEqual(keys);
    const ext = writeUnit(spec, {
      ...base,
      extensions: { x: { keys: () => [["ledger", "s"]], apply: async () => null } },
    });
    expect(ext.keysOf({ op: "extension", name: "x", input: {} })).toEqual([["ledger", "s"]]);
    await expect(tx.begin((t: TxSql) => acquireLocks(t, [], Number.NaN))).rejects.toThrow(
      /positive integer/,
    );
  });

  test("a held ref slot refuses an addRef to it; a refusal by the vocabulary comes before any wait", async () => {
    const s = slug("slot");
    await one(person(s));
    const other = openSecond();
    const impatient = writeUnit(spec, { audit: true, lockTimeoutMs: 50 });
    const ref = { op: "addRef", entity: key("person", s), surface: "notes", nativeId: s } as const;
    try {
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let taken = () => {};
      const locked = new Promise<void>((r) => {
        taken = r;
      });
      const holder = other.transactor.begin(async (t: TxSql) => {
        await acquireLocks(t, [["surface:notes", s]], 2_000);
        taken();
        await held;
      });
      try {
        await locked;
        await expect(run([ref], impatient)).rejects.toBeInstanceOf(WriteContentionError);
        // Checked before the lock: refused, not timed out.
        await expect(
          run([ref, { op: "upsertEntity", kind: "spaceship", slug: "x", name: "X" }], impatient),
        ).rejects.toBeInstanceOf(WriteRefusedError);
      } finally {
        release();
        await holder;
      }
    } finally {
      await other.close();
    }
  });

  test("a held key refuses the second writer within the timeout; acquireLocks holds the same key", async () => {
    const s = slug("held-key");
    await one(person(s));
    const other = openSecond();
    const impatient = writeUnit(spec, { audit: true, lockTimeoutMs: 50 });
    try {
      for (const hold of [
        (t: TxSql) => w.apply(t, "holder", [person(s, { description: "held" })]),
        (t: TxSql) => acquireLocks(t, w.keysOf(person(s)), 2_000),
      ]) {
        let release = () => {};
        const held = new Promise<void>((r) => {
          release = r;
        });
        let taken = () => {};
        const locked = new Promise<void>((r) => {
          taken = r;
        });
        const holder = other.transactor.begin(async (t: TxSql) => {
          await hold(t);
          taken();
          await held;
        });
        try {
          await locked;
          const refused = run([person(s, { description: "late" })], impatient);
          await expect(refused).rejects.toBeInstanceOf(WriteContentionError);
          await expect(refused).rejects.toMatchObject({ sqlState: "55P03" });
        } finally {
          release();
          await holder;
        }
      }
      // Released: the same call now lands.
      expect((await one(person(s, { description: "late" }), impatient)).change).toBe("updated");
    } finally {
      await other.close();
    }
  });

  test("a create that meets a row it was not serialized against is contention, not a silent overwrite", async () => {
    // A writer that skips the lock: its uncommitted row is invisible to the
    // unit's read, so the unit takes the create path and its INSERT waits on
    // the unique index until the intruder commits.
    const s = slug("race");
    const other = openSecond();
    try {
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let taken = () => {};
      const inserted = new Promise<void>((r) => {
        taken = r;
      });
      const intruder = other.transactor.begin(async (t: TxSql) => {
        await t.unsafe(
          `INSERT INTO ${T("entities")} (slug, kind, name, actor) VALUES ($1, 'person', 'x', 'intruder')`,
          [s],
        );
        taken();
        await held;
      });
      await inserted;
      const attempt = run([person(s, { description: "mine" })]);
      // Wait until the unit is blocked on its INSERT, then let the intruder commit.
      const watcher = openSecond();
      try {
        for (let i = 0; i < 300; i++) {
          const waiting = await watcher.transactor.sql.unsafe<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE $1`,
            [`INSERT INTO "${sc}"."entities"%`],
          );
          if (Number(waiting[0]?.n) > 0) break;
          await Bun.sleep(10);
        }
      } finally {
        await watcher.close();
      }
      release();
      await intruder;
      await expect(attempt).rejects.toBeInstanceOf(WriteContentionError);
      await expect(attempt).rejects.toMatchObject({ sqlState: "23505" });
      const [row] = await rows<{ actor: string; description: string | null }>(
        `SELECT actor, description FROM ${T("entities")} WHERE slug = $1`,
        [s],
      );
      expect(row).toEqual({ actor: "intruder", description: null });
    } finally {
      await other.close();
    }
  });

  test("a transaction that is not READ COMMITTED is refused before any write", async () => {
    const s = slug("iso");
    await expect(
      tx.begin(async (t: TxSql) => {
        await t.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        return w.apply(t, ACTOR, [person(s)]);
      }),
    ).rejects.toThrow(/READ COMMITTED/i);
    await expect(
      tx.begin(async (t: TxSql) => {
        await t.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        await acquireLocks(t, [["person", s]], 2_000);
      }),
    ).rejects.toBeInstanceOf(WriteRefusedError);
    expect(await rows(`SELECT 1 FROM ${T("entities")} WHERE slug = $1`, [s])).toEqual([]);
  });

  test("a handle that is not inside a transaction is refused: its locks would not hold", async () => {
    const s = slug("no-tx");
    await expect(w.apply(tx.sql as unknown as TxSql, ACTOR, [person(s)])).rejects.toThrow(
      /not inside a transaction/,
    );
    expect(await rows(`SELECT 1 FROM ${T("entities")} WHERE slug = $1`, [s])).toEqual([]);
  });

  test("an error names the op it came from, and the ops before it stay written until the caller rolls back", async () => {
    const s = slug("half");
    let seen = 0;
    const refused = tx.begin(async (t: TxSql) => {
      try {
        await w.apply(t, ACTOR, [
          person(s),
          { op: "updateEntity", kind: "person", slug: "nobody-at-all", body: "x" },
        ]);
      } catch (err) {
        seen = Number(
          (
            await t.unsafe<{ n: number }>(
              `SELECT count(*)::int AS n FROM ${T("entities")} WHERE slug = $1`,
              [s],
            )
          )[0]?.n,
        );
        throw err;
      }
    });
    await expect(refused).rejects.toMatchObject({ name: "WriteRefusedError", opIndex: 1 });
    expect(seen).toBe(1);
    expect(await rows(`SELECT 1 FROM ${T("entities")} WHERE slug = $1`, [s])).toEqual([]);
    await expect(
      run([person(s), { op: "upsertEntity", kind: "spaceship", slug: "x", name: "X" }]),
    ).rejects.toMatchObject({ opIndex: 1 });
  });

  test("with the audit sink off, the same writes leave no audit rows", async () => {
    const quiet = writeUnit(spec, { audit: false, lockTimeoutMs: 2_000 });
    const mark = await auditCount();
    const s = slug("quiet");
    await run([person(s), person(s, { description: "changed" })], quiet);
    expect(await auditCount()).toBe(mark);
  });
});
