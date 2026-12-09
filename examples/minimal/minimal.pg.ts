// The day-one checklist (docs/target.md §9), run against the example app on
// every transactor kind. Each test is one checklist line, in order: later
// lines read what earlier ones wrote.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TxSql } from "../../src/db/index.ts";
import { openSecond, openTestTransactor } from "../../src/db/transactor.pg-support.ts";
import {
  embedChunks,
  WriteContentionError,
  WriteRefusedError,
  writeUnit,
} from "../../src/graph/index.ts";
import {
  lockDriver,
  openBunSqlClient,
  openPostgresJsClient,
} from "../../src/lock/fixtures.pg-support.ts";
import { bunSqlLockSession, postgresJsLockSession } from "../../src/lock/index.ts";
import {
  applyMigrations,
  filenameTracker,
  migrateSlice,
  rootstockSource,
  sqlFolderFrom,
} from "../../src/migrate/index.ts";
import type { CallRecord } from "../../src/serve/index.ts";
import { receiveManifest, receivePush } from "../../src/source/index.ts";
import { checkEnvelope, searchTool } from "../../src/tools/index.ts";
import {
  ACTOR,
  archivalPolicy,
  chatDoor,
  config,
  embedder,
  MIGRATION,
  migrationText,
  packDeps,
  QUESTIONS,
  syncNotes,
  unit,
} from "./app.ts";
import { CHAT, NOTES, pushRecordOf } from "./corpus.ts";
import { callTool, minimalService } from "./serve.ts";

const db = openTestTransactor();
const tx = db.transactor;
const sc = `minimal_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const c = config(sc);
const T = (t: string) => `"${sc}".${t}`;
const openLock = () =>
  lockDriver() === "bun-sql"
    ? bunSqlLockSession(openBunSqlClient(), c.lock)
    : postgresJsLockSession(openPostgresJsClient(), c.lock);
const count = async (t: string, where = "true") =>
  Number(
    (await tx.sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${T(t)} WHERE ${where}`))[0]
      ?.n,
  );

beforeAll(async () => {
  await tx.sql.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
});

afterAll(async () => {
  await tx.sql.unsafe(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`);
  await db.close();
});

describe("day one", () => {
  test("1. the graph tables come from the template, through rootstock's migrate", async () => {
    const enc = new TextEncoder();
    const slice = migrateSlice({ schema: sc });
    const result = await applyMigrations(
      tx,
      slice,
      [
        rootstockSource(slice),
        {
          name: "graph",
          tracker: filenameTracker({ schema: sc, table: "graph_migrations" }),
          migrations: sqlFolderFrom([MIGRATION], () => enc.encode(migrationText(sc)), {
            name: "graph",
          }),
        },
      ],
      {
        entry: "deploy",
        backup: { skip: "throwaway test database" },
        fix: "bun src/migrate.ts apply --manual",
      },
    );
    expect(result.applied.map((a) => a.id)).toContain(MIGRATION);
    expect(await count("entities")).toBe(0);
  });

  test("2. one source runs through runPull and the run reconciles", async () => {
    const { report } = await syncNotes(tx, c, openLock);
    expect(report.status).toBe("ok");
    expect(report).toMatchObject({ listed: 4, written: 4, quarantined: 0, unchanged: 0 });
    const [run] = await tx.sql.unsafe<{ reconciled: boolean }>(
      `SELECT reconciled FROM ${T("runs")} WHERE job = 'notes-sync' ORDER BY started_at DESC LIMIT 1`,
    );
    expect(run?.reconciled).toBe(true);
    expect(await count("entities", "kind = 'artifact'")).toBe(4);
    expect(await count("entities", "kind = 'person'")).toBe(2);
    expect(await count("relationships", "rel_type = 'ABOUT'")).toBe(6);
    expect(await count("chunks")).toBeGreaterThanOrEqual(4);
  });

  test("3. a second run writes nothing: unchanged records skip, no audit rows", async () => {
    const audit = await count("audit");
    const { report } = await syncNotes(tx, c, openLock);
    expect(report).toMatchObject({ listed: 4, written: 0, unchanged: 4 });
    expect(await count("audit")).toBe(audit);
  });

  test("4. writes go through the write unit: compare, audit, bounded locks, vocabulary rules", async () => {
    const w = unit(c);
    const person = {
      op: "upsertEntity" as const,
      kind: "person",
      slug: "ines-okafor",
      name: "Ines Okafor",
    };
    const [same] = await tx.begin((t: TxSql) => w.apply(t, ACTOR, [person]));
    expect(same?.change).toBe("unchanged");
    const [changed] = await tx.begin((t: TxSql) =>
      w.apply(t, ACTOR, [{ ...person, description: "Runs safety walkthroughs." }]),
    );
    expect(changed?.change).toBe("updated");
    expect(await count("audit", "action = 'entity.update'")).toBe(1);

    await expect(
      tx.begin((t: TxSql) =>
        w.apply(t, ACTOR, [
          { op: "upsertEntity", kind: "org", slug: "tool-library", name: "Tool Library" },
          {
            op: "relate",
            source: { kind: "person", slug: "ines-okafor" },
            target: { kind: "org", slug: "tool-library" },
            relType: "AFFILIATED_WITH",
          },
        ]),
      ),
    ).rejects.toBeInstanceOf(WriteRefusedError);

    const other = openSecond();
    try {
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      const holder = other.transactor.begin(async (t: TxSql) => {
        await unit(c).apply(t, "other", [{ ...person, description: "held" }]);
        await held;
      });
      await Bun.sleep(100);
      const impatient = writeUnit(c.spec, { audit: true, lockTimeoutMs: 50 });
      try {
        await expect(
          tx.begin((t: TxSql) => impatient.apply(t, ACTOR, [person])),
        ).rejects.toBeInstanceOf(WriteContentionError);
      } finally {
        release();
        await holder;
      }
    } finally {
      await other.close();
    }
  });

  test("5. a record the source drops is archived, never deleted, behind the brake", async () => {
    const without = () => NOTES.filter((n) => n.id !== "notes/inventory.md");
    const { reconcile } = await syncNotes(tx, c, openLock, without);
    expect(reconcile).toEqual({ archived: 1, parked: 0, unparked: 0 });
    expect(
      await count("surface_refs", "native_id = 'notes/inventory.md' AND archived_at IS NOT NULL"),
    ).toBe(1);
    expect(await count("entities", "slug = 'notes-inventory-md' AND archived_at IS NOT NULL")).toBe(
      1,
    );
    const { reconcile: empty } = await syncNotes(tx, c, openLock, () => []);
    expect(empty).toMatchObject({ refused: "empty" });
  });

  test("6. a holder pushes through the push door: verdicts, then a manifest with stale ids", async () => {
    const door = chatDoor(c);
    const begin = <T>(fn: (t: TxSql) => Promise<T>) => tx.begin(fn);
    const records = CHAT.map(pushRecordOf);
    const one = records[0] as (typeof records)[number];
    const first = await receivePush(begin, door, [
      ...records,
      { ...one, id: "chat/bad", contentHash: "0" },
    ]);
    expect(first.counts).toEqual({ indexed: 2, unchanged: 0, skipped: 0, error: 1 });
    expect((await receivePush(begin, door, records)).counts.unchanged).toBe(2);
    expect(await count("relationships", "rel_type = 'PARTICIPANT'")).toBe(4);
    const manifest = await tx.begin((t: TxSql) =>
      receiveManifest(
        t,
        { ...door, policy: archivalPolicy(c), nowMs: Date.now(), maxStale: 100 },
        {
          entries: [
            { id: one.id, contentHash: one.contentHash },
            { id: "chat/new", contentHash: "x" },
          ],
        },
      ),
    );
    expect(manifest.reconciled).toEqual({ archived: 1, parked: 0, unparked: 0 });
    expect(manifest.stale).toEqual(["chat/new"]);
  });

  test("7. chunks are stamped and embedded outside any transaction, once", async () => {
    const first = await embedChunks(tx.sql, c.spec, embedder, { limit: 1_000 });
    expect(first.written).toBe(first.candidates);
    expect(first.candidates).toBe(await count("chunks"));
    expect((await embedChunks(tx.sql, c.spec, embedder, { limit: 1_000 })).candidates).toBe(0);
    expect(await count("chunk_embeddings", `model = '${embedder.model}' AND dims = 16`)).toBe(
      await count("chunks"),
    );
  });

  test("8. search returns one list per leg, a fused list, its lexical mode and coverage", async () => {
    const r = await searchTool(packDeps(tx, c), { query: "ventilation fan shelving quotes" });
    expect(Object.keys(r.legs).sort()).toEqual(["entities", "passages", "vector"]);
    expect(r.fused[0]?.slug).toBe("notes-workshop-move-md");
    expect(r.lexicalMode.passages).toBe("all");
    expect(r.coverage).toMatchObject({ queryEmbedded: true });
    const loose = await searchTool(packDeps(tx, c), { query: "toaster spaceship" });
    expect(loose.lexicalMode.passages).toBe("any");
    expect(checkEnvelope(r)).toEqual([]);
  });

  test("9. the pack is served through serve: structured content, read-only, every call logged", async () => {
    const records: CallRecord[] = [];
    const service = minimalService(packDeps(tx, c), records);
    const list = await service.handle(
      new Request("http://minimal.example.test/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      {},
    );
    if (!list) throw new Error("no answer");
    const tools = (
      (await list.json()) as {
        result: { tools: { name: string; annotations: unknown; outputSchema: unknown }[] };
      }
    ).result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "lib_context_pack",
      "lib_history",
      "lib_neighborhood",
      "lib_read",
      "lib_resolve",
      "lib_search",
    ]);
    for (const t of tools) {
      expect(t.annotations).toMatchObject({ readOnlyHint: true });
      expect(t.outputSchema).toBeDefined();
    }
    const pack = (await callTool(service, "lib_context_pack", {
      kind: "person",
      slug: "tomas-reyes",
    })) as {
      result: {
        structuredContent: {
          pack: { neighborhood: { nodes: unknown[] } };
          untrusted: { fields: string[] };
        };
      };
    };
    expect(pack.result.structuredContent.pack.neighborhood.nodes.length).toBeGreaterThan(1);
    expect(pack.result.structuredContent.untrusted.fields).toContain("pack.entity.body");
    const resolved = (await callTool(service, "lib_resolve", {
      kind: "person",
      name: "ines okafor",
    })) as {
      result: { structuredContent: { method: string } };
    };
    expect(resolved.result.structuredContent.method).toBe("name");
    const hist = (await callTool(service, "lib_history", {
      kind: "person",
      slug: "ines-okafor",
    })) as {
      result: { structuredContent: { entries: { action: string }[] } };
    };
    expect(hist.result.structuredContent.entries.map((e) => e.action)).toContain("entity.update");
    expect(records.map((r) => r.tool)).toEqual(["lib_context_pack", "lib_resolve", "lib_history"]);
  });

  test("10. three eval questions: each answer's source is in the fused top 3", async () => {
    for (const { q, expect: want } of QUESTIONS) {
      const r = await searchTool(packDeps(tx, c), { query: q, limit: 3 });
      expect(
        r.fused.map((h) => `${h.kind}/${h.slug}`),
        q,
      ).toContain(want);
    }
  });
});
