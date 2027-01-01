/**
 * examples/minimal: a whole GraphRAG app built only from rootstock. What is
 * here is what any app writes itself: its vocabulary, its mappings, its
 * policy numbers, its sources' connectors and its eval questions. The
 * day-one checklist (docs/target.md §9) runs against it in CI.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { Transactor } from "../../src/db/index.ts";
import { type EmbedSlice, embedSlice } from "../../src/embed/index.ts";
import {
  defaultEmbedTable,
  defineVocabulary,
  type Embedder,
  type GraphSpec,
  graphSchemaSql,
  graphSpec,
  paragraphChunker,
  type WriteOp,
  writeUnit,
} from "../../src/graph/index.ts";
import { hashEmbedder } from "../../src/graph/testing.ts";
import { acquireRunLock, type LockSession, lockSlice } from "../../src/lock/index.ts";
import { type CursorTable, cursorTable } from "../../src/queue/index.ts";
import { trusted } from "../../src/retrieval/index.ts";
import type { PullReport } from "../../src/runner/index.ts";
import {
  proportionalBrake,
  type QuarantineTable,
  quarantineTable,
  type RunsSlice,
  runsSlice,
} from "../../src/runs/index.ts";
import {
  type ArchivalPolicy,
  type Connector,
  contentHashOf,
  fieldsV1,
  graphLoader,
  type Mapping,
  type PushDoor,
  type ReconcileOutcome,
  runConnector,
} from "../../src/source/index.ts";
import {
  answerContract,
  dateRangeFilter,
  type PackDeps,
  type PackOptions,
  registerGraphTools,
  TOOL_NAMES,
} from "../../src/tools/index.ts";
import { NOTES, type Note } from "./corpus.ts";

// --- vocabulary and schema ---------------------------------------------------

export const vocabulary = defineVocabulary({
  kinds: [{ name: "tool", meaning: "A lendable tool in the library's inventory." }],
  surfaces: ["notes", "chat"],
});

export const DIMS = 16;
export const MIGRATION = "20261209200000_graph.sql";
export const spec = (schema: string): GraphSpec =>
  graphSpec({ schema, vocabulary, languages: [{ code: "en", config: "english" }], dims: DIMS });
export const migrationText = (schema: string): string => graphSchemaSql(spec(schema));

export const embedder: Embedder = hashEmbedder(DIMS);
export const chunker = paragraphChunker(400);
export const ACTOR = "minimal-sync";

// --- policy numbers (config-as-code) -----------------------------------------

export interface AppConfig {
  readonly spec: GraphSpec;
  readonly runs: RunsSlice;
  readonly quarantine: QuarantineTable;
  readonly cursors: CursorTable;
  readonly lock: ReturnType<typeof lockSlice>;
  readonly embed: EmbedSlice;
}

export function config(schema: string): AppConfig {
  const t = { schema };
  const job = (lock: string, modes: string[]) => ({
    lock,
    modes,
    reconciles: true,
    metered: false,
    maxAgeHours: 24,
    interruptedGraceHours: 2,
    staleHeartbeatSeconds: 300,
  });
  return {
    spec: spec(schema),
    lock: lockSlice({
      table: t,
      profile: "lock",
      names: ["notes-sync", "chat-push"],
      heartbeatSeconds: 5,
      probeStallSeconds: 10,
      maxRecoveries: 3,
      endTimeoutSeconds: 1,
      wait: { maxMs: 0, pollIntervalMs: 50 },
    }),
    runs: runsSlice(
      {
        modes: ["incremental", "push"],
        jobs: {
          "notes-sync": job("notes-sync", ["incremental"]),
          "chat-push": job("chat-push", ["push"]),
        },
        prices: {},
        // The target's default listing brake: refuse a pass archiving more than max(50, 10% of held).
        brakes: { archive: { share: 0.1, allowance: 50, armAt: 0, rounding: "ceil" } },
        budgets: {},
        breakers: {},
        retention: { keepDays: 30 },
        maxCountKeys: 50,
        maxReasonChars: 500,
        maxScopeBytes: 65_536,
      },
      t,
    ),
    quarantine: quarantineTable({ table: t, maxPayloadBytes: 65_536, maxReasonChars: 500 }),
    cursors: cursorTable({ table: t, value: "jsonb", maxNameChars: 200, maxValueChars: 10_000 }),
    // The target's chunk vectors, stamped with the embedder's model; a run
    // rewrites at most 10 000 stored vectors unless --allow-mass-reembed.
    embed: embedSlice(
      {
        model: embedder.model,
        chunking: null,
        tables: {
          chunks: defaultEmbedTable(spec(schema), {
            cap: 10_000,
            overrideFlag: "--allow-mass-reembed",
          }),
        },
      },
      t,
    ),
  };
}

export const archivalPolicy = (c: AppConfig, graceMs = 0): ArchivalPolicy => {
  const brake = proportionalBrake("archive", c.runs);
  return { graceMs, wouldRefuse: (a) => brake.judge({ ...a, override: false }).wouldRefuse };
};

// --- mappings: the app's business logic --------------------------------------

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const person = (name: string) => ({ kind: "person", slug: slug(name), name });

export const mapNote: Mapping = (r) => {
  const doc = { kind: "artifact", slug: slug(r.nativeId) };
  const people = (r.meta.people as string[]).map(person);
  const project = r.meta.project as string | null;
  const ops: WriteOp[] = [
    { op: "upsertEntity", ...doc, name: r.title, body: r.body, attrs: { edited: r.updatedAt } },
    {
      op: "addRef",
      entity: doc,
      surface: "notes",
      nativeId: r.nativeId,
      url: null,
      contentHash: r.contentHash,
      snapshotAsOf: r.updatedAt,
    },
    ...people.map((p): WriteOp => ({ op: "upsertEntity", ...p })),
  ];
  const about: { target: { kind: string; slug: string }; relType: string }[] = people.map((p) => ({
    target: p,
    relType: "ABOUT",
  }));
  if (project) {
    const proj = { kind: "project", slug: slug(project) };
    ops.push({ op: "upsertEntity", ...proj, name: project });
    for (const p of people)
      ops.push({ op: "relate", source: proj, target: p, relType: "INVOLVES" });
    about.push({ target: proj, relType: "ABOUT" });
  }
  const sourceRef = { surface: "notes", nativeId: r.nativeId };
  ops.push({
    op: "reconcileEdges",
    source: doc,
    relTypes: ["ABOUT"],
    desired: about,
    policy: "archive",
    sourceRef,
  });
  return { ops, chunk: { entity: doc, body: r.body } };
};

export const mapChatDay: Mapping = (r) => {
  const doc = { kind: "artifact", slug: slug(r.nativeId) };
  const speakers = (r.meta.speakers as string[]).map(person);
  return {
    ops: [
      { op: "upsertEntity", ...doc, name: r.title, body: r.body, attrs: { edited: r.updatedAt } },
      {
        op: "addRef",
        entity: doc,
        surface: "chat",
        nativeId: r.nativeId,
        contentHash: r.contentHash,
        snapshotAsOf: r.updatedAt,
      },
      ...speakers.map((s): WriteOp => ({ op: "upsertEntity", ...s })),
      // Participants are source data: the app's policy here is delete, not archive.
      {
        op: "reconcileEdges",
        source: doc,
        relTypes: ["PARTICIPANT"],
        desired: speakers.map((s) => ({ target: s, relType: "PARTICIPANT" })),
        policy: "delete",
      },
    ],
    chunk: { entity: doc, body: r.body },
  };
};

// --- a pull source: a synthetic notes folder ---------------------------------

const noteRecord = (n: Note) => {
  const fields = {
    title: n.title,
    body: n.body,
    url: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    meta: { people: n.people, project: n.project },
  };
  return { ...fields, nativeId: n.id, contentHash: contentHashOf(fields) };
};

export function notesConnector(store: () => readonly Note[] = () => NOTES): Connector {
  return {
    surface: "notes",
    capabilities: { incremental: false, canBeComplete: true },
    hashRule: fieldsV1,
    cursorOf: () => null,
    async list() {
      return {
        refs: store().map((n) => ({
          externalId: n.id,
          contentHash: noteRecord(n).contentHash,
          cursor: null,
        })),
        complete: true,
      };
    },
    async fetch(ref) {
      const n = store().find((x) => x.id === ref.externalId);
      if (!n) throw new Error(`gone: ${ref.externalId}`);
      return { ...noteRecord(n), externalId: ref.externalId };
    },
  };
}

export const unit = (c: AppConfig) => writeUnit(c.spec, { audit: true, lockTimeoutMs: 2_000 });

/** One sync of the notes source: lock, pull, then retract what the listing dropped. */
export async function syncNotes(
  tx: Transactor,
  c: AppConfig,
  openLock: () => LockSession,
  store: () => readonly Note[] = () => NOTES,
): Promise<{ report: PullReport; reconcile: ReconcileOutcome | null }> {
  const deps = { now: () => Date.now(), randomUUID: () => crypto.randomUUID() };
  const lock = await acquireRunLock(openLock, c.lock, "notes-sync", {
    ...deps,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    sleep: (ms) => Bun.sleep(ms),
  });
  let reconcile: ReconcileOutcome | null = null;
  try {
    lock.startKeepalive();
    const connector = notesConnector(store);
    const report = await runConnector(
      {
        job: "notes-sync",
        mode: "incremental",
        connector,
        // The connector's own hash rule: the host refuses a loader with another.
        loader: graphLoader({
          ...c,
          unit: unit(c),
          mapping: mapNote,
          surface: connector.surface,
          hashRule: connector.hashRule,
          actor: ACTOR,
          chunker,
          sql: tx.sql,
          tx,
        }),
        policy: { archival: archivalPolicy(c), allowAllVanished: true },
        tx,
        runs: c.runs,
        quarantine: c.quarantine,
        cursors: c.cursors,
        lock,
        batchSize: 25,
        fetchConcurrency: 4,
        // On the run row, so a refused pass is visible and alertable.
        onDecision: (d, applied, ctx) => {
          if (d.refused) ctx.count(`archive_refused_${d.refused.reason}`);
          reconcile = d.refused
            ? {
                refused: d.refused.reason === "brake" ? "brake" : "empty",
                planned: d.planned,
                held: d.held,
              }
            : (applied ?? { archived: 0, parked: 0, unparked: 0 });
          for (const [k, n] of Object.entries(applied ?? {})) if (n > 0) ctx.count(k, n);
        },
      },
      { runs: deps },
    );
    return { report, reconcile };
  } finally {
    await lock.release();
  }
}

// --- the push door: a holder that reads a source this app cannot reach ------

export const chatDoor = (c: AppConfig): PushDoor => ({
  spec: c.spec,
  unit: unit(c),
  surface: "chat",
  mapping: mapChatDay,
  actor: "minimal-push",
  chunker,
  maxRecords: 200,
  maxIdChars: 200,
  maxBodyChars: 200_000,
});

// --- tools -------------------------------------------------------------------

/** When the source says a record changed; both mappings store it. */
const EDITED = trusted("e.attrs->>'edited'");

export const packDeps = (tx: Transactor, c: AppConfig): PackDeps => ({
  sql: tx.sql,
  spec: c.spec,
  embedder,
  limits: { searchMax: 20, bodyMaxChars: 2_000, neighborhoodMaxNodes: 50, historyMax: 20 },
  // Short results come back whole, the top three in full, at most 12k characters in all.
  documents: { wholeBelowChars: 2_000, fullTopN: 3, budgetChars: 12_000 },
  sourceDateOf: EDITED,
  paging: {},
  filters: dateRangeFilter(EDITED),
});

/** The app's tool prefix; every pack tool is `lib_<name>`. */
export const TOOL_PREFIX = "lib";

/** How to answer from these tools: serve.ts sends it as the server's instructions. */
export const CONTRACT = { prefix: TOOL_PREFIX, paging: true };

/** What `serve`'s `registerTools` calls: the whole pack under the app's prefix. */
export const registerTools = (server: McpServer, deps: PackDeps, extend?: PackOptions["extend"]) =>
  registerGraphTools(server, {
    prefix: TOOL_PREFIX,
    tools: TOOL_NAMES,
    deps,
    contract: answerContract(CONTRACT),
    extend,
  });

// --- eval: three questions, each answered by the pack's search ---------------

export const QUESTIONS = [
  { q: "Where is the workshop moving?", expect: "artifact/notes-workshop-move-md" },
  {
    q: "who does the safety walkthrough for power tools",
    expect: "artifact/notes-lending-rules-md",
  },
  { q: "when is the repair cafe", expect: "artifact/notes-repair-cafe-md" },
] as const;
