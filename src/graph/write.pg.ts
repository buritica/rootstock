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
  defineVocabulary,
  type Extension,
  edgeReaches,
  graphSchemaSql,
  graphSpec,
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
    expect(await one(ref)).toEqual({ op: "addRef", id: created.id, change: "unchanged" });
    expect((await one({ ...ref, touch: true })).change).toBe("touched");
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
    const { role: _role, ...roleless } = edge;
    await expect(run([roleless])).rejects.toThrow(/needs a role/);

    const archive = { op: "archiveEdge", source: edge.source, target: edge.target } as const;
    const archived = await one({ ...archive, relType: "AFFILIATED_WITH" });
    expect(archived).toEqual({ op: "archiveEdge", id: created.id, change: "archived" });
    expect((await one({ ...archive, relType: "AFFILIATED_WITH" })).change).toBe("unchanged");
    // The archived row does not hold the triple: relating again makes a new edge.
    const again = await one(edge);
    expect(again.change).toBe("created");
    expect(again.id).not.toBe(created.id);
    expect((await auditsSince(mark)).map((a) => a.action)).toEqual([
      "relationship.create",
      "relationship.update",
      "relationship.archive",
      "relationship.create",
    ]);
    await expect(run([{ ...edge, source: key("person", "nobody-here") }])).rejects.toThrow(
      /^relate source: no active person/,
    );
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
    expect(r).toMatchObject({ op: "extension", value: ea?.id });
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
    expect(stableJson({ b: 1, a: { d: 1, c: [2, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[2,{"y":2,"z":1}],"d":1},"b":1}',
    );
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
      // Let the unit reach its INSERT and block there before the intruder commits.
      await Bun.sleep(300);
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

  test("with the audit sink off, the same writes leave no audit rows", async () => {
    const quiet = writeUnit(spec, { audit: false, lockTimeoutMs: 2_000 });
    const mark = await auditCount();
    const s = slug("quiet");
    await run([person(s), person(s, { description: "changed" })], quiet);
    expect(await auditCount()).toBe(mark);
  });
});
