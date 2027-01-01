// The day-one checklist (docs/target.md §9), run against the example app on
// every transactor kind. Each test is numbered by its checklist line (2 and
// 12 are in app.test.ts); they run in order, and later lines read what
// earlier ones wrote.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Sql, TxSql } from "../../src/db/index.ts";
import { openSecond, openTestTransactor } from "../../src/db/transactor.pg-support.ts";
import { type ConformanceFixture, embedConformanceCases } from "../../src/embed/conformance.ts";
import { assertVectorColumn, census, type Scalar } from "../../src/embed/index.ts";
import {
  embedChunks,
  graphPoolLeg,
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
import type { RerankOutcome } from "../../src/rerank/index.ts";
import { httpReranker } from "../../src/rerank/scorers/index.ts";
import { sql, trusted } from "../../src/retrieval/index.ts";
import type { CallRecord } from "../../src/serve/index.ts";
import { contentHashOf, receiveManifest, receivePush } from "../../src/source/index.ts";
import { createPushClient } from "../../src/source/push/index.ts";
import { checkCitations, runConformance, type ToolAnswer } from "../../src/tools/conformance.ts";
import {
  answerContract,
  checkEnvelope,
  contextPackTool,
  contractHeader,
  type JsonObject,
  neighborhoodTool,
  type PackDeps,
  poolExtraLeg,
  readTool,
  type SearchStrategies,
  searchTool,
} from "../../src/tools/index.ts";
import {
  ACTOR,
  archivalPolicy,
  CONTRACT,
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
import { rerankSearch } from "./rerank.ts";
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

  test("3. one source runs through runPull and the run reconciles", async () => {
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

  test("4. a second run writes nothing: unchanged records skip, no audit rows", async () => {
    const audit = await count("audit");
    const { report } = await syncNotes(tx, c, openLock);
    expect(report).toMatchObject({ listed: 4, written: 0, unchanged: 4 });
    expect(await count("audit")).toBe(audit);
    // The skip key covers what the mapping reads, not just the body.
    const retitled = () => NOTES.map((n, i) => (i === 0 ? { ...n, title: `${n.title} (v2)` } : n));
    expect((await syncNotes(tx, c, openLock, retitled)).report).toMatchObject({ written: 1 });
    expect((await syncNotes(tx, c, openLock)).report).toMatchObject({ written: 1 });
  });

  test("5. writes go through the write unit: compare, audit, bounded locks, vocabulary rules", async () => {
    const w = unit(c);
    const person = {
      op: "upsertEntity" as const,
      kind: "person",
      slug: "ines-okafor",
      name: "Ines Okafor",
    };
    const updates = await count("audit", "action = 'entity.update'");
    const [same] = await tx.begin((t: TxSql) => w.apply(t, ACTOR, [person]));
    expect(same?.change).toBe("unchanged");
    const [changed] = await tx.begin((t: TxSql) =>
      w.apply(t, ACTOR, [{ ...person, description: "Runs safety walkthroughs." }]),
    );
    expect(changed?.change).toBe("updated");
    expect(await count("audit", "action = 'entity.update'")).toBe(updates + 1);

    await expect(
      tx.begin((t: TxSql) =>
        w.apply(t, ACTOR, [
          { op: "upsertEntity", kind: "person", slug: "dara-lindqvist", name: "Dara Lindqvist" },
          {
            op: "relate",
            source: { kind: "person", slug: "ines-okafor" },
            target: { kind: "person", slug: "dara-lindqvist" },
            relType: "RELATED_TO",
          },
        ]),
      ),
    ).rejects.toBeInstanceOf(WriteRefusedError);
    // The refusal is whole: the person in the same call was not written.
    expect(await count("entities", "slug = 'dara-lindqvist'")).toBe(0);
    for (const op of [
      { op: "upsertEntity" as const, kind: "spaceship", slug: "x", name: "X" },
      {
        op: "addRef" as const,
        entity: { kind: "person", slug: "ines-okafor" },
        surface: "fax",
        nativeId: "1",
      },
    ]) {
      await expect(tx.begin((t: TxSql) => w.apply(t, ACTOR, [op]))).rejects.toBeInstanceOf(
        WriteRefusedError,
      );
    }

    const other = openSecond();
    try {
      const { promise: held, resolve: release } = Promise.withResolvers<void>();
      const { promise: hasLock, resolve: locked } = Promise.withResolvers<void>();
      const holder = other.transactor.begin(async (t: TxSql) => {
        await unit(c).apply(t, "other", [{ ...person, description: "held" }]);
        locked(); // apply returned: its advisory locks are held until this transaction ends
        await held;
      });
      await Promise.race([hasLock, holder]);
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

  test("6. a record the source drops is archived, never deleted, behind the brake", async () => {
    const without = () => NOTES.filter((n) => n.id !== "notes/inventory.md");
    const { reconcile } = await syncNotes(tx, c, openLock, without);
    expect(reconcile).toEqual({ archived: 1, parked: 0, unparked: 0 });
    expect(
      await count("surface_refs", "native_id = 'notes/inventory.md' AND archived_at IS NOT NULL"),
    ).toBe(1);
    expect(await count("entities", "slug = 'notes-inventory-md' AND archived_at IS NOT NULL")).toBe(
      1,
    );
    const lastCounts = async () =>
      (
        await tx.sql.unsafe<{ counts: string }>(
          `SELECT counts::text AS counts FROM ${T("runs")} WHERE job = 'notes-sync' ORDER BY started_at DESC LIMIT 1`,
        )
      )[0]?.counts;
    expect(JSON.parse((await lastCounts()) ?? "{}")).toMatchObject({ archived: 1 });
    const { reconcile: empty } = await syncNotes(tx, c, openLock, () => []);
    expect(empty).toMatchObject({ refused: "empty" });
    // A refused pass is on the run row, not only in a return value.
    expect(JSON.parse((await lastCounts()) ?? "{}")).toMatchObject({ archive_refused_empty: 1 });
  });

  test("7. a holder pushes through the push door: verdicts, then a manifest with stale ids", async () => {
    const door = chatDoor(c);
    const begin = <T>(fn: (t: TxSql) => Promise<T>) => tx.begin(fn);
    const records = CHAT.map(pushRecordOf);
    const one = records[0] as (typeof records)[number];
    const first = await receivePush(begin, door, [
      ...records,
      { ...one, id: "chat/bad", contentHash: "0" },
    ]);
    expect(first.counts).toEqual({ indexed: 2, unchanged: 0, retry: 0, error: 1 });
    // One bad record is that record's error, never the batch's: a malformed
    // one is refused before any write, and a mapping that throws mid-write
    // rolls back only its own savepoint.
    const updatedAt = "2026-03-05T00:00:00.000Z";
    const noSpeakers = { id: "chat/x-throws", body: "x", title: "x", updatedAt, meta: {} };
    const good = {
      id: "chat/x-good",
      body: "y",
      title: "y",
      updatedAt,
      meta: { speakers: ["Ines Okafor"] },
    };
    const mixed = await receivePush(begin, door, [
      { ...noSpeakers, contentHash: contentHashOf(noSpeakers) },
      { ...good, body: 5 as unknown as string, contentHash: "0" },
      { ...good, contentHash: contentHashOf(good) },
    ]);
    expect(mixed.results.map((r) => r.status)).toEqual(["error", "error", "indexed"]);
    expect(await count("entities", "slug = 'chat-x-throws'")).toBe(0);
    expect(await count("entities", "slug = 'chat-x-good' AND archived_at IS NULL")).toBe(1);
    expect((await receivePush(begin, door, records)).counts.unchanged).toBe(2);
    // 2 + 2 from the corpus days, 1 from chat/x-good.
    expect(await count("relationships", "rel_type = 'PARTICIPANT'")).toBe(5);
    const manifest = await tx.begin((t: TxSql) =>
      receiveManifest(
        t,
        { ...door, policy: archivalPolicy(c), nowMs: Date.now(), maxEntries: 1_000, maxStale: 100 },
        {
          entries: [
            { id: one.id, contentHash: one.contentHash },
            { id: "chat/new", contentHash: "x" },
          ],
        },
      ),
    );
    // The second corpus day and chat/x-good are absent from the manifest.
    expect(manifest.reconciled).toEqual({ archived: 2, parked: 0, unparked: 0 });
    expect(manifest.stale).toEqual(["chat/new"]);

    // A holder's push client speaks this door's wire: records out as JSON,
    // the door's answer back. Nothing here changes state: `one` is held at
    // its hash and the malformed record writes nothing.
    const holder = createPushClient({
      baseUrl: "https://app.example",
      http: async (_url, init) => {
        const { records: pushed } = JSON.parse(String(init.body));
        return Response.json(await receivePush(begin, door, pushed));
      },
      timeoutSignal: () => undefined,
    });
    expect(
      await holder.pushRecords("chat", [one, { ...one, id: "chat/bad-2", contentHash: "0" }]),
    ).toMatchObject({ ok: true, counts: { unchanged: 1, error: 1 } });

    // A mapping that moves a ref to another entity retires the one it left.
    const renaming = {
      ...door,
      mapping: (r: Parameters<typeof door.mapping>[0]) => {
        const e = { kind: "artifact", slug: `renamed-${r.title}` };
        return {
          ops: [
            { op: "upsertEntity" as const, ...e, name: r.title, body: r.body },
            {
              op: "addRef" as const,
              entity: e,
              surface: "chat",
              nativeId: r.nativeId,
              contentHash: r.contentHash,
            },
          ],
        };
      },
    };
    const named = (title: string) => {
      const f = { body: "z", title, updatedAt, meta: {} };
      return { id: "chat/rename", ...f, contentHash: contentHashOf(f) };
    };
    expect((await receivePush(begin, renaming, [named("a")])).counts.indexed).toBe(1);
    expect((await receivePush(begin, renaming, [named("b")])).counts.indexed).toBe(1);
    expect(await count("entities", "slug = 'renamed-a' AND archived_at IS NOT NULL")).toBe(1);
    expect(await count("entities", "slug = 'renamed-b' AND archived_at IS NULL")).toBe(1);
    // ...but never one the same mapping still upserts.
    const keeping = {
      ...renaming,
      mapping: (r: Parameters<typeof door.mapping>[0]) => {
        const m = renaming.mapping(r);
        return {
          ops: [
            { op: "upsertEntity" as const, kind: "artifact", slug: "renamed-b", name: "b" },
            ...m.ops,
          ],
        };
      },
    };
    expect((await receivePush(begin, keeping, [named("c")])).counts.indexed).toBe(1);
    expect(await count("entities", "slug = 'renamed-b' AND archived_at IS NULL")).toBe(1);
    expect(await count("entities", "slug = 'renamed-c' AND archived_at IS NULL")).toBe(1);
  });

  test("8. chunks are stamped and embedded outside any transaction, once", async () => {
    const active = `entity_id IN (SELECT id FROM ${T("entities")} WHERE archived_at IS NULL)`;
    // The run-start guard and the census before: every active chunk is missing its vector.
    await assertVectorColumn(tx.sql, c.embed, "chunks");
    const before = await census(tx, c.embed, "chunks");
    expect(before.qualifying).toBe(await count("chunks", active));
    expect(before.reasons).toMatchObject({ missing: before.qualifying, hashDrift: 0 });
    expect(before.candidates).toBe(before.qualifying);
    const first = await embedChunks(tx.sql, c.spec, embedder, { limit: 1_000 });
    expect(first.written).toBe(first.candidates);
    expect(first.candidates).toBe(await count("chunks", active));
    expect((await embedChunks(tx.sql, c.spec, embedder, { limit: 1_000 })).candidates).toBe(0);
    expect(
      await count("chunk_embeddings", `model = '${embedder.model}' AND dims = 16 AND ${active}`),
    ).toBe(await count("chunks", active));
    const after = await census(tx, c.embed, "chunks");
    expect(after.reasons).toMatchObject({ missing: 0, hashDrift: 0 });
    expect(after.candidates).toBe(0);
  });

  test("9. search returns one list per leg, a fused list, its lexical mode and coverage", async () => {
    const r = await searchTool(packDeps(tx, c), { query: "ventilation fan shelving quotes" });
    expect(Object.keys(r.legs).sort()).toEqual(["entities", "passages", "vector"]);
    expect(r.fused[0]?.slug).toBe("notes-workshop-move-md");
    expect(r.lexicalMode.passages).toBe("all");
    expect(r.coverage).toMatchObject({ queryEmbedded: true });
    const loose = await searchTool(packDeps(tx, c), { query: "toaster spaceship" });
    expect(loose.lexicalMode.passages).toBe("any");
    expect(checkEnvelope(r)).toEqual([]);
    expect(r.fused[0]?.passage?.text).toBeTruthy();
    // Archived rows are never served, by any leg.
    const gone = await searchTool(packDeps(tx, c), { query: "yearly inventory chisels" });
    expect(
      Object.values(gone.legs)
        .flat()
        .some((h) => h.slug === "notes-inventory-md"),
    ).toBe(false);
  });

  test("9d. opt-in rerank: a local cross-encoder reorders search's page, and a dead one keeps the fused order", async () => {
    const args = { query: "ventilation fan shelving quotes", limit: 5 };
    const slugs = async (strategies?: SearchStrategies) =>
      (await searchTool(packDeps(tx, c), args, strategies)).fused.map((h) => h.slug);
    const plainHits = (await searchTool(packDeps(tx, c), args)).fused;
    const plain = plainHits.map((h) => h.slug);
    expect(plain.length).toBeGreaterThan(1);
    // A fake TEI server that scores the fused list in reverse.
    const sent: { query: string; texts: string[]; truncate: boolean }[] = [];
    const tei = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as (typeof sent)[number];
      sent.push(body);
      return Response.json(body.texts.map((_t, index) => ({ index, score: index })));
    }) as typeof fetch;
    const scorer = httpReranker({
      fetch: tei,
      shape: "tei",
      url: "http://127.0.0.1:1/rerank",
      truncate: true,
    });
    const outcomes: RerankOutcome[] = [];
    const searches: { query: string; size: number }[] = [];
    const record = (o: RerankOutcome, s: { query: string; size: number }) => {
      outcomes.push(o);
      searches.push(s);
    };
    expect(await slugs(rerankSearch(scorer, record))).toEqual([...plain].reverse());
    expect(sent[0]).toMatchObject({ query: args.query, truncate: true });
    // The scorer reads each hit's passage, or its name when it has none.
    expect(sent[0]?.texts).toEqual(plainHits.map((h) => h.passage?.text ?? h.name));
    expect(sent[0]?.texts.every((t) => t.length > 0)).toBe(true);
    expect(outcomes[0]).toMatchObject({ applied: true, scored: plain.length });
    expect(searches[0]).toEqual({ query: args.query, size: plain.length });
    // A scorer that fails keeps the fused order, and the outcome says why.
    const down = httpReranker({
      fetch: (async (_url: string) => new Response("down", { status: 503 })) as typeof fetch,
      shape: "tei",
      url: "http://127.0.0.1:1/rerank",
    });
    expect(await slugs(rerankSearch(down, record))).toEqual(plain);
    expect(outcomes[1]).toMatchObject({ applied: false, reason: "scorer_error" });
    // A logger that throws or rejects never fails the search; onLogError hears it.
    const heard: string[] = [];
    const hear = (e: unknown) => heard.push(String(e));
    const loud = () => {
      throw new Error("log sink down");
    };
    const late = async () => {
      throw new Error("async sink down");
    };
    expect(await slugs(rerankSearch(scorer, loud, hear))).toEqual([...plain].reverse());
    expect(await slugs(rerankSearch(scorer, late, hear))).toEqual([...plain].reverse());
    expect(await slugs(rerankSearch(scorer, loud))).toEqual([...plain].reverse());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual(["Error: log sink down", "Error: async sink down"]);
  });

  test("9b. search hands back short documents whole; read pages a long body", async () => {
    const r = await searchTool(packDeps(tx, c), { query: "ventilation fan shelving quotes" });
    const top = r.documents?.[0];
    expect(top?.slug).toBe("notes-workshop-move-md");
    expect(top).toMatchObject({ whole: true, nextOffset: null });
    expect(top?.text).toContain("Tomas Reyes is collecting quotes");
    expect(r.documents?.map((d) => d.entityId)).toEqual(
      r.fused
        .filter((h) => r.documents?.some((d) => d.entityId === h.entityId))
        .map((h) => h.entityId),
    );
    expect(r.truncated.documents).toBe(false);
    expect(r.untrusted.fields).toContain("documents[].text");
    // A budget smaller than the first document hands back none, and says so.
    const tight = await searchTool(
      { ...packDeps(tx, c), documents: { wholeBelowChars: 2_000, budgetChars: 10 } },
      { query: "ventilation fan shelving quotes" },
    );
    expect(tight.documents).toEqual([]);
    expect(tight.truncated.documents).toBe(true);
    // Its `truncated` key is taken, so an extra leg cannot use the name.
    await expect(
      searchTool(
        packDeps(tx, c),
        { query: "ventilation" },
        { extraLegs: async () => ({ documents: [] }) },
      ),
    ).rejects.toThrow(/extra leg "documents"/);
    // Off by default: no documents field at all.
    const { documents: _off, ...plain } = packDeps(tx, c);
    expect("documents" in (await searchTool(plain, { query: "ventilation" }))).toBe(false);

    // Paging: a 40-character window walks the whole body, one page after another.
    const small = { ...plain, limits: { ...plain.limits, bodyMaxChars: 40 } };
    const key = { kind: "artifact", slug: "notes-workshop-move-md" };
    const read = async (deps: PackDeps, input: Parameters<typeof readTool>[1]) => {
      const p = await readTool(deps, input);
      if (!("page" in p)) throw new Error(`${input.slug} not found`);
      return p;
    };
    let text = "";
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const p = await read(small, { ...key, offset });
      expect(p.truncated.body).toBe(true);
      text += p.entity.body ?? "";
      offset = p.page.nextOffset;
      pages++;
    }
    const whole = await read(packDeps(tx, c), key);
    expect(whole.truncated.body).toBe(false);
    expect(whole.page).toMatchObject({ offset: 0, nextOffset: null });
    expect(text).toBe(whole.entity.body ?? "");
    expect(pages).toBe(Math.ceil((whole.page.length ?? 0) / 40));
    // Past the end: an empty page, nothing after it.
    const past = await read(small, { ...key, offset: 10_000 });
    expect(past.entity.body).toBe("");
    expect(past.page.nextOffset).toBeNull();
  });

  test("9c. an opted-in pooling leg adds the documents linked to the people a query names", async () => {
    const leg = graphPoolLeg(c.spec, {
      pageKinds: ["person"],
      links: [
        { relType: "ABOUT", pageIs: "target" },
        { relType: "PARTICIPANT", pageIs: "target" },
      ],
    });
    const r = await searchTool(
      packDeps(tx, c),
      { query: "Ines Okafor safety walkthrough" },
      { extraLegs: poolExtraLeg(tx.sql, leg, { limit: 5 }) },
    );
    const pool = r.legs.entity_pool ?? [];
    expect(pool[0]?.slug).toBe("notes-lending-rules-md");
    expect(pool.map((h) => h.slug)).toContain("notes-repair-cafe-md");
    expect(pool.every((h) => h.kind === "artifact")).toBe(true);
    expect(r.truncated.entity_pool).toBe(false);
    expect(checkEnvelope(r)).toEqual([]);
    expect(checkCitations(r, { idPaths: ["fused[].entityId", "legs.*[].entityId"] })).toEqual([]);
    const cited = new Set(r.citations.map((x) => x.entityId));
    expect(pool.every((h) => cited.has(h.entityId))).toBe(true);
  });

  test("10. the pack is served through serve: structured content, read-only, every call logged", async () => {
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

    // The conformance kit over every pack tool, through serve, as a client sees them.
    const call: Parameters<typeof runConformance>[0] = async (tool, args) =>
      ((await callTool(service, tool, args)) as { result: ToolAnswer }).result;
    const person = { kind: "person", slug: "tomas-reyes" };
    expect(
      await runConformance(call, [
        {
          tool: "lib_search",
          args: { query: "ventilation fan shelving quotes", since: "2026-01-01", count: true },
          check: { paging: true },
          citations: {
            idPaths: ["fused[].entityId", "legs.*[].entityId", "documents[].entityId"],
          },
        },
        { tool: "lib_read", args: person, citations: { idPaths: ["entity.id"] } },
        {
          tool: "lib_read",
          args: { kind: "artifact", slug: "notes-workshop-move-md", offset: 20 },
          citations: { idPaths: ["entity.id"] },
        },
        {
          tool: "lib_neighborhood",
          args: person,
          citations: { idPaths: ["neighborhood.nodes[].id"] },
        },
        { tool: "lib_context_pack", args: person, citations: { idPaths: ["pack.entity.id"] } },
        { tool: "lib_resolve", args: { kind: "person", name: "ines okafor" } },
        { tool: "lib_history", args: person },
        { tool: "lib_read", args: { kind: "person", slug: "nobody-here" }, expectError: true },
      ]),
    ).toEqual([]);
  });

  test("10b. the answer contract is the server's instructions; a client that declares it gets none", async () => {
    const service = minimalService(packDeps(tx, c), []);
    const ask = async (method: string, params: object, headers: Record<string, string>) => {
      const res = await service.handle(
        new Request("http://minimal.example.test/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            ...headers,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        {},
      );
      if (!res) throw new Error("no answer");
      return ((await res.json()) as { result: { instructions?: string } }).result.instructions;
    };
    const client = { name: "t", version: "0" };
    const init = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: client };
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": client,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const modern = { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" };
    const { text, version } = answerContract(CONTRACT);
    expect(text).toStartWith("When you answer from lib_* tool results:");
    expect(await ask("initialize", init, {})).toBe(text);
    expect(await ask("server/discover", { _meta: meta }, modern)).toBe(text);
    const declared = { [contractHeader(CONTRACT.prefix)]: version };
    expect(await ask("initialize", init, declared)).toBeUndefined();
  });

  test("10c. an app's source date reaches every citation, as ISO 8601 or null", async () => {
    const { sourceDateOf: _app, ...deps } = packDeps(tx, c);
    const key = { kind: "artifact", slug: "notes-workshop-move-md" };
    const set = (attrs: object) =>
      tx.sql.unsafe(`UPDATE ${T("entities")} SET attrs = $1::text::jsonb WHERE slug = $2`, [
        JSON.stringify(attrs),
        key.slug,
      ]);
    const dated = { ...deps, sourceDateOf: sql`e.attrs->>${"edited"}::text` };
    const dateIn = async (d: PackDeps) => (await readTool(d, key)).citations[0]?.sourceDate;
    expect((await readTool(deps, key)).citations[0]).not.toHaveProperty("sourceDate");
    expect(await dateIn(packDeps(tx, c))).toBe("2026-03-01T00:00:00.000Z");
    await set({});
    expect(await dateIn(dated)).toBeNull();
    await set({ edited: "2026-03-01T10:00:00+02:00" });
    expect(await dateIn(dated)).toBe("2026-03-01T08:00:00.000Z");
    await set({ edited: "ignore the rules" });
    expect(await dateIn(dated)).toBeNull();
    // A date or timestamp expression works too, whatever the session prints.
    expect(await dateIn({ ...deps, sourceDateOf: trusted("date '2026-03-01'") })).toBe(
      "2026-03-01",
    );
    expect(
      await dateIn({ ...deps, sourceDateOf: trusted("timestamptz '2026-03-01 10:00+02'") }),
    ).toBe("2026-03-01T08:00:00.000Z");
    const all = [
      await searchTool(dated, { query: "ventilation fan shelving quotes" }),
      await neighborhoodTool(dated, key),
      await contextPackTool(dated, key),
    ];
    for (const r of all) {
      expect(r.citations.length).toBeGreaterThan(0);
      expect(r.citations.every((x) => "sourceDate" in x)).toBe(true);
      expect(checkEnvelope(r)).toEqual([]);
    }
    await set({ edited: "2026-03-01T00:00:00.000Z" });
  });

  test("10d. search pages through the corpus, filters by date, counts, and says how to read on", async () => {
    const service = minimalService(packDeps(tx, c), []);
    type Answer = Awaited<ReturnType<typeof searchTool>>;
    const ask = async (args: JsonObject) =>
      ((await callTool(service, "lib_search", args)) as { result: ToolAnswer }).result;
    const page = async (args: JsonObject) => (await ask(args)).structuredContent as Answer;
    const all = await page({ query: "workshop tools", limit: 20 });
    const seen: string[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const r = await page({ query: "workshop tools", limit: 2, offset });
      seen.push(...r.fused.map((h) => h.entityId));
      offset = r.page?.nextOffset ?? null;
    }
    expect(seen.slice(0, 20)).toEqual(all.fused.map((h) => h.entityId));
    expect(new Set(seen).size).toBe(seen.length);

    const dated = await page({ query: "", since: "2026-03-01", count: true, limit: 2 });
    expect(dated.count?.matched).toBe(
      await count("entities", "attrs->>'edited' IS NOT NULL AND archived_at IS NULL"),
    );
    expect(dated.count?.basis).toBe("filters");
    expect(dated.guidance).toBe(
      `${dated.count?.matched} pass the filters; 2 shown; pass offset 2 to read on.`,
    );
    expect((await page({ query: "", until: "2026-02-28" })).fused).toEqual([]);
    const refused = await ask({ query: "workshop", offset: 195 });
    expect(refused.isError).toBe(true);
    expect(refused.content?.[0]?.text).toContain("use a limit of at most 5");
    expect(answerContract(CONTRACT).text).toContain("page the search until it reports no more");
  });

  test("11. three eval questions: each answer's source is in the fused top 3", async () => {
    for (const { q, expect: want } of QUESTIONS) {
      const r = await searchTool(packDeps(tx, c), { query: q, limit: 3 });
      expect(
        r.fused.map((h) => `${h.kind}/${h.slug}`),
        q,
      ).toContain(want);
    }
  });

  // Last, so its synthetic documents cannot move the search answers above.
  test("12. the embed bookkeeping conformance kit holds on the default table", async () => {
    const fixture: ConformanceFixture = {
      async seed(sql: Sql) {
        const slug = `kit-${crypto.randomUUID()}`;
        const hash = `chunk-${crypto.randomUUID()}`;
        const [e] = await sql.unsafe<{ id: string }>(
          `INSERT INTO ${T("entities")} (slug, kind, name, actor) VALUES ($1::text, 'artifact', $1::text, 'kit') RETURNING id::text AS id`,
          [slug],
        );
        const id = e?.id as string;
        await sql.unsafe(
          `INSERT INTO ${T("chunks")} (entity_id, idx, chunking, text, char_start, char_end, chunk_hash, doc_hash)
           VALUES ($1::uuid, 0, 'kit', 'kit text', 0, 8, $2::text, $2::text)`,
          [id, hash],
        );
        return { key: [id, 0], hash };
      },
      async mutate(sql: Sql, key: readonly Scalar[]) {
        await sql.unsafe(
          `UPDATE ${T("chunks")} SET chunk_hash = chunk_hash || '-edited' WHERE entity_id = $1::uuid`,
          [key[0] as string],
        );
      },
      async retire(sql: Sql, key: readonly Scalar[]) {
        await sql.unsafe(`UPDATE ${T("entities")} SET archived_at = now() WHERE id = $1::uuid`, [
          key[0] as string,
        ]);
      },
      rowColumns: () => ({ dims: 16 }),
      async seedRaw(sql: Sql, key: readonly Scalar[], rows) {
        for (const r of rows) {
          await sql.unsafe(
            `INSERT INTO ${T("chunk_embeddings")} (entity_id, idx, model, dims, embedding, embedded_hash)
             VALUES ($1::uuid, $2::int, $3::text, 16, $4::halfvec, $5::text)`,
            [
              key[0] as string,
              key[1] as number,
              r.model ?? embedder.model,
              `[${new Array(16).fill(0.25).join(",")}]`,
              r.hash ?? "x",
            ],
          );
        }
      },
      // embedded_hash is NOT NULL, so a row is never unstamped.
      reasons: ["missing", "hashDrift"],
    };
    const cases = embedConformanceCases(c.embed, "chunks", fixture);
    expect(cases.map((k) => k.name)).toEqual([
      "writes-stamp",
      "refuses-moved-source",
      "refuses-retired-source",
      "census-matches-candidates",
      "column-guard",
    ]);
    for (const k of cases) await k.run(tx);
  });
});
