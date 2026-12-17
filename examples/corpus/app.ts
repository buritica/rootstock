/**
 * examples/corpus: a document-corpus app built only from rootstock. Its
 * documents are talks turned into prose, in three languages, each paragraph
 * with the second it starts at. Nothing here is transcript-specific in
 * rootstock: the talks are ordinary documents whose segments carry anchors,
 * chunked on those segments, stemmed in their own language, embedded through
 * an OpenAI-compatible endpoint, searched with deep links into the video,
 * and measured with the eval kit.
 */
import * as z from "zod/v4";
import type { Transactor } from "../../src/db/index.ts";
import {
  type Chunker,
  defineVocabulary,
  type Embedder,
  type GraphSpec,
  graphSchemaSql,
  graphSpec,
  type Segment,
  segmentChunker,
  writeUnit,
} from "../../src/graph/index.ts";
import { acquireRunLock, type LockSession, lockSlice } from "../../src/lock/index.ts";
import { type CursorTable, cursorTable } from "../../src/queue/index.ts";
import { sql, trusted } from "../../src/retrieval/index.ts";
import { type PullReport, runPull } from "../../src/runner/index.ts";
import {
  type QuarantineTable,
  quarantineTable,
  type RunsSlice,
  runsSlice,
} from "../../src/runs/index.ts";
import {
  type Connector,
  contentHashOf,
  fieldsV1,
  graphPullSource,
  type Mapping,
  type SourceRecord,
} from "../../src/source/index.ts";
import { dateRangeFilter, mediaFragmentLink, type PackDeps } from "../../src/tools/index.ts";
import { TALKS, type TalkDocument } from "./corpus.ts";

// --- schema: one generic graph, chunk anchors and per-chunk language on ------

export const vocabulary = defineVocabulary({ kinds: [], surfaces: ["video"] });
export const LANGUAGES = [
  { code: "en", config: "english" },
  { code: "es", config: "spanish" },
  { code: "pt", config: "portuguese" },
] as const;
export const DIMS = 16;
export const MIGRATION = "20261213070000_graph.sql";
export const spec = (schema: string): GraphSpec =>
  graphSpec({
    schema,
    vocabulary,
    languages: LANGUAGES,
    dims: DIMS,
    chunks: { anchors: true, language: true },
  });
export const migrationText = (schema: string): string => graphSchemaSql(spec(schema));

/** Whole paragraphs, at most 400 characters and three minutes of video per chunk. */
export const chunker: Chunker = segmentChunker({ maxChars: 400, maxSpan: 180 });
export const ACTOR = "corpus-sync";

export interface AppConfig {
  readonly spec: GraphSpec;
  readonly runs: RunsSlice;
  readonly quarantine: QuarantineTable;
  readonly cursors: CursorTable;
  readonly lock: ReturnType<typeof lockSlice>;
}

export function config(schema: string): AppConfig {
  const t = { schema };
  return {
    spec: spec(schema),
    lock: lockSlice({
      table: t,
      profile: "lock",
      names: ["talks-sync"],
      heartbeatSeconds: 5,
      probeStallSeconds: 10,
      maxRecoveries: 3,
      endTimeoutSeconds: 1,
      wait: { maxMs: 0, pollIntervalMs: 50 },
    }),
    runs: runsSlice(
      {
        modes: ["incremental"],
        jobs: {
          "talks-sync": {
            lock: "talks-sync",
            modes: ["incremental"],
            reconciles: true,
            metered: false,
            maxAgeHours: 24,
            interruptedGraceHours: 2,
            staleHeartbeatSeconds: 300,
          },
        },
        prices: {},
        brakes: {},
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
  };
}

// --- the mapping: a talk is an artifact with a timed body ---------------------

/** The converter's spans as rootstock segments (a last `end_s` from a rounded duration may fall before its start). */
export function segmentsOf(d: TalkDocument): Segment[] {
  return d.segments.map((s) => ({
    charStart: s.start_char,
    charEnd: s.end_char,
    start: s.start_s,
    end: Math.max(s.start_s, s.end_s),
    // `und` is not a declared language: its chunks are stemmed in every one.
    lang: s.language,
  }));
}

const slugOf = (id: string) => id.replace(/[^a-z0-9]+/gi, "-").toLowerCase();

export const mapTalk: Mapping = (r) => {
  const d = r.meta.talk as TalkDocument;
  const doc = { kind: "artifact", slug: slugOf(r.nativeId) };
  return {
    ops: [
      {
        op: "upsertEntity",
        ...doc,
        name: r.title,
        body: r.body,
        attrs: { ...d.metadata, lang: d.language, deep_link: d.anchor.deep_link },
      },
      {
        op: "addRef",
        entity: doc,
        surface: "video",
        nativeId: r.nativeId,
        url: r.url ?? null,
        contentHash: r.contentHash,
        snapshotAsOf: r.updatedAt,
      },
    ],
    chunk: { entity: doc, body: r.body, segments: segmentsOf(d), lang: d.language },
  };
};

export function talkRecord(d: TalkDocument): SourceRecord {
  const fields = {
    title: d.title,
    body: d.text,
    url: d.url,
    updatedAt: `${d.metadata.published}T00:00:00.000Z`,
    meta: { talk: d },
  };
  return { ...fields, nativeId: d.id, contentHash: contentHashOf(fields) };
}

export function talksConnector(store: () => readonly TalkDocument[] = () => TALKS): Connector {
  return {
    surface: "video",
    capabilities: { incremental: false, canBeComplete: true },
    hashRule: fieldsV1,
    cursorOf: () => null,
    async list() {
      return {
        refs: store().map((d) => ({
          externalId: d.id,
          contentHash: talkRecord(d).contentHash,
          cursor: null,
        })),
        complete: true,
      };
    },
    async fetch(ref) {
      const d = store().find((x) => x.id === ref.externalId);
      if (!d) throw new Error(`gone: ${ref.externalId}`);
      return { ...talkRecord(d), externalId: ref.externalId };
    },
  };
}

/** One sync: lock, pull every talk, write what changed. */
export async function syncTalks(
  tx: Transactor,
  c: AppConfig,
  openLock: () => LockSession,
  store: () => readonly TalkDocument[] = () => TALKS,
): Promise<PullReport> {
  const deps = { now: () => Date.now(), randomUUID: () => crypto.randomUUID() };
  const lock = await acquireRunLock(openLock, c.lock, "talks-sync", {
    ...deps,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    sleep: (ms) => Bun.sleep(ms),
  });
  try {
    lock.startKeepalive();
    const source = graphPullSource({
      spec: c.spec,
      unit: writeUnit(c.spec, { audit: true, lockTimeoutMs: 2_000 }),
      connector: talksConnector(store),
      mapping: mapTalk,
      job: "talks-sync",
      actor: ACTOR,
      chunker,
      sql: tx.sql,
    });
    return await runPull(
      {
        tx,
        runs: c.runs,
        quarantine: c.quarantine,
        cursors: c.cursors,
        source,
        mode: "incremental",
        lock,
        batchSize: 25,
        fetchConcurrency: 4,
      },
      { runs: deps },
    );
  } finally {
    await lock.release();
  }
}

// --- tools: search with deep links and the app's own filters ------------------

const PUBLISHED = trusted("e.attrs->>'published'");

export const packDeps = (tx: Transactor, c: AppConfig, embedder: Embedder | null): PackDeps => ({
  sql: tx.sql,
  spec: c.spec,
  embedder,
  limits: { searchMax: 20, bodyMaxChars: 2_000, neighborhoodMaxNodes: 50, historyMax: 20 },
  sourceDateOf: PUBLISHED,
  // Each talk carries its own link template, spelled with the converter's `{start_s}`.
  anchorTemplate: {
    of: trusted("e.attrs->>'deep_link'"),
    tokens: { start: "start_s", end: "end_s" },
  },
  anchorLink: mediaFragmentLink,
  filters: {
    ...dateRangeFilter(PUBLISHED),
    tier: {
      input: z.enum(["A", "B"]),
      describe: "Only talks of this tier.",
      where: (v) => sql`e.attrs->>'tier' = ${v}`,
    },
    lang: {
      input: z.enum(["en", "es", "pt"]),
      describe: "Only talks in this language.",
      where: (v) => sql`e.attrs->>'lang' = ${v}`,
    },
  },
});
