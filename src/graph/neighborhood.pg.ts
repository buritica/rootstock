// The reads around one entity against a real database, on every transactor
// kind: the walk against a recursive-CTE oracle, the one-hop read's caps and
// rank hooks, and the context pack.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TxSql } from "../db/index.ts";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import { sql } from "../retrieval/index.ts";
import {
  contextPack,
  defineVocabulary,
  graphSchemaSql,
  graphSpec,
  incidentEdges,
  neighborhood,
} from "./index.ts";

const db = openTestTransactor();
const tx = db.transactor;
const sc = `hood_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const spec = graphSpec({
  schema: sc,
  vocabulary: defineVocabulary({ kinds: [], surfaces: ["notes"] }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
});
const T = (t: string) => `"${sc}".${t}`;
const q = <R>(text: string, params: readonly unknown[] = []) =>
  tx.sql.unsafe<R>(text, [...params]) as Promise<R[]>;

let n = 0;
async function entity(
  slug: string,
  o: { kind?: string; attrs?: object; body?: string | null; archived?: boolean } = {},
): Promise<string> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO ${T("entities")} (slug, kind, name, body, attrs, actor, archived_at)
     VALUES ($1, $2, $3, $4, $5::text::jsonb, 'test', CASE WHEN $6::boolean THEN now() END) RETURNING id`,
    [
      slug,
      o.kind ?? "person",
      `Name ${slug}`,
      o.body ?? null,
      JSON.stringify(o.attrs ?? {}),
      !!o.archived,
    ],
  );
  if (!row) throw new Error("no row");
  return row.id;
}
async function edge(
  source: string,
  target: string,
  relType = "RELATED_TO",
  o: { role?: string; attrs?: object; archived?: boolean; at?: number } = {},
): Promise<string> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO ${T("relationships")} (source_id, target_id, rel_type, role, attrs, actor, created_at, archived_at)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5::text::jsonb, 'test',
             timestamptz '2026-01-01' + make_interval(secs => $6::int), CASE WHEN $7::boolean THEN now() END)
     RETURNING id`,
    [
      source,
      target,
      relType,
      o.role ?? null,
      JSON.stringify(o.attrs ?? {}),
      o.at ?? ++n,
      !!o.archived,
    ],
  );
  if (!row) throw new Error("no row");
  return row.id;
}

/** Every node within `depth` hops by a recursive CTE, sorted, cut at `max`: the walk's definition. */
async function oracle(rootId: string, depth: number, max: number) {
  const rows = await q<{ id: string; distance: number }>(
    `WITH RECURSIVE walk(id, distance) AS (
       SELECT $1::uuid, 0
       UNION
       SELECT CASE WHEN r.source_id = w.id THEN r.target_id ELSE r.source_id END, w.distance + 1
         FROM walk w
         JOIN ${T("relationships")} r ON (r.source_id = w.id OR r.target_id = w.id) AND r.archived_at IS NULL
         JOIN ${T("entities")} m ON m.id = CASE WHEN r.source_id = w.id THEN r.target_id ELSE r.source_id END
          AND m.archived_at IS NULL
        WHERE w.distance < $2)
     SELECT e.id, min(w.distance)::int AS distance FROM walk w
       JOIN ${T("entities")} e ON e.id = w.id AND e.archived_at IS NULL
      GROUP BY e.id, e.slug ORDER BY distance, e.slug, e.id LIMIT $3`,
    [rootId, depth, max + 1],
  );
  return { kept: rows.slice(0, max), truncated: rows.length > max };
}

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

describe("neighborhood", () => {
  test("equals the recursive walk on a random graph, at every depth and cap", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      ids.push(
        await entity(`rnd-${String((i * 17) % 40).padStart(2, "0")}-${i}`, {
          archived: i % 13 === 5,
        }),
      );
    }
    let seed = 7;
    const rand = (k: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % k;
    };
    for (let i = 0; i < 90; i++) {
      const a = ids[rand(40)] as string;
      const b = ids[rand(40)] as string;
      if (a === b) continue;
      await q(
        `INSERT INTO ${T("relationships")} (source_id, target_id, rel_type, actor, archived_at)
         VALUES ($1::uuid, $2::uuid, 'RELATED_TO', 'test', CASE WHEN $3::boolean THEN now() END)
         ON CONFLICT DO NOTHING`,
        [a, b, i % 11 === 3],
      );
    }
    for (const root of [ids[0], ids[1], ids[2], ids[9]] as string[]) {
      for (const depth of [1, 2] as const) {
        for (const max of [1, 2, 3, 5, 8, 40]) {
          const got = await neighborhood(tx.sql, spec, root, { depth, maxNodes: max });
          const want = await oracle(root, depth, max);
          expect(got.nodes.map((x) => [x.id, x.distance])).toEqual(
            want.kept.map((x) => [x.id, x.distance]),
          );
          expect(got.truncated).toBe(want.truncated);
          const kept = new Set(got.nodes.map((x) => x.id));
          const [{ edges }] = (await q<{ edges: number }>(
            `SELECT count(*)::int AS edges FROM ${T("relationships")}
              WHERE archived_at IS NULL AND source_id IN (SELECT (jsonb_array_elements_text($1::text::jsonb))::uuid)
                AND target_id IN (SELECT (jsonb_array_elements_text($1::text::jsonb))::uuid)`,
            [JSON.stringify([...kept])],
          )) as [{ edges: number }];
          expect(got.edges.length).toBe(edges);
          for (const e of got.edges) {
            expect(kept.has(e.sourceId) && kept.has(e.targetId)).toBe(true);
          }
        }
      }
    }
  });

  test("edges among the kept nodes, oldest first, with role and attrs; picked node attrs only", async () => {
    const root = await entity("hub-a", { attrs: { subtype: "x", secret: "s" } });
    const b = await entity("hub-b", { attrs: { subtype: "proposal" } });
    const c = await entity("hub-c");
    const gone = await entity("hub-gone", { archived: true });
    const e1 = await edge(root, b, "AFFILIATED_WITH", {
      role: "employee",
      attrs: { k: 1 },
      at: 20,
    });
    const e2 = await edge(c, b, "RELATED_TO", { at: 10 });
    await edge(root, c, "OWNED_BY", { archived: true });
    await edge(c, root, "OWNED_BY", { at: 30 });
    await edge(root, gone, "OWNED_BY");
    const got = await neighborhood(tx.sql, spec, root, {
      depth: 1,
      maxNodes: 10,
      nodeAttrs: ["subtype"],
    });
    expect(got.nodes.map((x) => [x.slug, x.distance, x.attrs])).toEqual([
      ["hub-a", 0, { subtype: "x" }],
      ["hub-b", 1, { subtype: "proposal" }],
      ["hub-c", 1, {}],
    ]);
    expect(got.truncated).toBe(false);
    // The c-b edge joins two depth-1 nodes the walk never crossed: still in the induced subgraph.
    expect(got.edges.map((x) => x.id).slice(0, 2)).toEqual([e2, e1]);
    expect(got.edges[1]).toMatchObject({
      relType: "AFFILIATED_WITH",
      role: "employee",
      attrs: { k: 1 },
    });
    expect(got.edges).toHaveLength(3);
  });

  test("an archived or missing root answers nothing; bad options throw", async () => {
    const gone = await entity("root-gone", { archived: true });
    expect(await neighborhood(tx.sql, spec, gone, { depth: 1, maxNodes: 5 })).toEqual({
      rootId: gone,
      nodes: [],
      edges: [],
      truncated: false,
    });
    await expect(
      neighborhood(tx.sql, spec, gone, { depth: 3 as 1, maxNodes: 5 }),
    ).rejects.toThrow();
    await expect(neighborhood(tx.sql, spec, gone, { depth: 1, maxNodes: 0 })).rejects.toThrow();
  });
});

describe("incidentEdges", () => {
  test("both directions, newest first per type and direction, cut per group", async () => {
    const me = await entity("inc-me");
    const others = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        entity(`inc-o${i}`, { kind: "event", attrs: { when: `2026-0${i}` } }),
      ),
    );
    const [o1, o2, o3, o4] = others as [string, string, string, string];
    await edge(me, o1, "AFFILIATED_WITH", { role: "employee", attrs: { role: "employee" }, at: 1 });
    await edge(o1, me, "PARTICIPANT", { at: 2 });
    await edge(o2, me, "PARTICIPANT", { at: 3 });
    await edge(o3, me, "PARTICIPANT", { at: 4 });
    await edge(o4, me, "PARTICIPANT", { at: 5, archived: true });
    const gone = await entity("inc-gone", { archived: true });
    await edge(gone, me, "PARTICIPANT", { at: 6 });
    const got = await incidentEdges(tx.sql, spec, me, { perGroup: 2, neighborAttrs: ["when"] });
    expect(got?.map((e) => [e.direction, e.relType, e.neighbor.slug, e.role])).toEqual([
      ["out", "AFFILIATED_WITH", "inc-o1", "employee"],
      ["in", "PARTICIPANT", "inc-o3", null],
      ["in", "PARTICIPANT", "inc-o2", null],
    ]);
    expect(got?.[1]?.neighbor.attrs).toEqual({ when: "2026-03" });
    expect(got?.[0]?.attrs).toEqual({ role: "employee" });
    expect(got?.[0]?.createdAt).toBe("2026-01-01T00:00:01.000Z");
  });

  test("the app's rank: its own group key, order and cap", async () => {
    const me = await entity("rank-me");
    const ev = await Promise.all(
      ["2026-05", "2026-01", "2026-09"].map((w, i) =>
        entity(`rank-ev${i}`, { kind: "event", attrs: { when: w } }),
      ),
    );
    const days = await Promise.all(
      [1, 2, 3].map((i) => entity(`rank-day${i}`, { kind: "artifact" })),
    );
    for (const [i, id] of [...ev, ...days].entries())
      await edge(id, me, "PARTICIPANT", { at: 100 + i });
    const got = await incidentEdges(tx.sql, spec, me, {
      perGroup: 50,
      rank: (direction) =>
        direction === "in"
          ? {
              partition: sql`(r.rel_type = 'PARTICIPANT' AND e.kind = 'event')`,
              order: sql`e.attrs ->> 'when' DESC NULLS LAST`,
              cap: sql`CASE WHEN e.kind = 'event' THEN ${2}::int ELSE ${1}::int END`,
            }
          : {},
    });
    expect(got?.map((e) => e.neighbor.slug).sort()).toEqual(["rank-day3", "rank-ev0", "rank-ev2"]);
  });

  test("null for an archived or missing entity", async () => {
    expect(
      await incidentEdges(tx.sql, spec, await entity("inc-x", { archived: true }), { perGroup: 1 }),
    ).toBeNull();
    expect(await incidentEdges(tx.sql, spec, crypto.randomUUID(), { perGroup: 1 })).toBeNull();
    await expect(incidentEdges(tx.sql, spec, crypto.randomUUID(), { perGroup: 0 })).rejects.toThrow(
      /perGroup/,
    );
    await expect(
      incidentEdges(tx.sql, spec, crypto.randomUUID(), { perGroup: 1, neighborAttrs: [""] }),
    ).rejects.toThrow(/attrs keys/);
  });
});

describe("contextPack", () => {
  test("body cut in code points, its whole length, the default neighborhood and active citations", async () => {
    const id = await entity("pack-a", { body: "🧰ab🧰cd" });
    const b = await entity("pack-b");
    await edge(id, b, "OWNED_BY");
    await q(
      `INSERT INTO ${T("surface_refs")} (entity_id, surface, native_id, url) VALUES ($1::uuid, 'notes', 'n1', 'u1'), ($1::uuid, 'notes', 'n2', null)`,
      [id],
    );
    await q(`UPDATE ${T("surface_refs")} SET archived_at = now() WHERE native_id = 'n2'`);
    const p = await contextPack(
      tx.sql,
      spec,
      { kind: "person", slug: "pack-a" },
      { maxBodyChars: 3, maxNodes: 5 },
    );
    expect(p?.entity.body).toBe("🧰ab");
    expect(p?.bodyTruncated).toBe(true);
    expect(p?.bodyLength).toBe(6);
    expect(p?.neighborhood.nodes.map((x) => x.slug)).toEqual(["pack-a", "pack-b"]);
    expect(p?.citations.map((c) => c.nativeId)).toEqual(["n1"]);
    const whole = await contextPack(tx.sql, spec, { id }, { maxBodyChars: 6, maxNodes: 5 });
    expect([whole?.entity.body, whole?.bodyTruncated]).toEqual(["🧰ab🧰cd", false]);
  });

  test("around replaces the neighborhood; archived and missing answer null", async () => {
    const id = await entity("pack-c");
    const p = await contextPack(
      tx.sql,
      spec,
      { id },
      { maxBodyChars: 10, around: async (x) => `around ${x}` },
    );
    expect(p?.neighborhood).toBe(`around ${id}`);
    expect(p?.entity.body).toBeNull();
    expect(p?.bodyLength).toBe(0);
    const gone = await entity("pack-gone", { archived: true });
    expect(
      await contextPack(tx.sql, spec, { id: gone }, { maxBodyChars: 1, maxNodes: 1 }),
    ).toBeNull();
    await expect(contextPack(tx.sql, spec, { id }, { maxBodyChars: 1 })).rejects.toThrow(
      /maxNodes or around/,
    );
    // Checked before the read, so a missing entity does not hide it behind null.
    await expect(
      contextPack(tx.sql, spec, { id: crypto.randomUUID() }, { maxBodyChars: 1 }),
    ).rejects.toThrow(/maxNodes or around/);
    await expect(
      contextPack(tx.sql, spec, { id }, { maxBodyChars: -1, maxNodes: 1 }),
    ).rejects.toThrow(/maxBodyChars/);
  });
});
