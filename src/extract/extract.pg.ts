// Extraction against a real database, on every transactor kind: generate,
// quote check, verify, write with evidence; due state, retries, dead and
// redrive; a changed text taking its evidence back. Synthetic text, fake models.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TxSql } from "../db/index.ts";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import {
  defineVocabulary,
  graphSchemaSql,
  graphSpec,
  joinSegments,
  segmentChunker,
  writeChunks,
  writeUnit,
} from "../graph/index.ts";
import {
  type Extractor,
  extractDue,
  extractionCensus,
  extractionSchemaSql,
  redriveExtractions,
  unsupportedClaimEdges,
} from "./index.ts";

const db = openTestTransactor();
const tx = db.transactor;
const sc = `extract_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const spec = graphSpec({
  schema: sc,
  vocabulary: defineVocabulary({
    kinds: [{ name: "technique", meaning: "A growing technique a talk teaches." }],
    edges: [
      {
        name: "TEACHES",
        meaning: "The talk teaches the technique.",
        structural: false,
        role: "optional",
      },
    ],
    surfaces: ["video"],
  }),
  languages: [{ code: "en", config: "english" }],
  dims: 4,
  chunks: { anchors: true },
});
const T = (t: string) => `"${sc}".${t}`;
const unit = writeUnit(spec, { audit: true, lockTimeoutMs: 2_000 });
const chunker = segmentChunker({ maxChars: 100 });
const ACTOR = "extract-test";

const TALK = { kind: "artifact", slug: "talk-1" };
const PARTS = [
  { text: "Mulching keeps the soil cool in summer.", start: 0, end: 40 },
  { text: "Composting turns kitchen scraps into food for the bed.", start: 40, end: 95 },
  { text: "Grafting is for another day.", start: 95, end: 120 },
];

let talkId = "";
async function writeTalk(parts: typeof PARTS) {
  const { body, segments } = joinSegments(parts);
  await tx.begin(async (t: TxSql) => {
    const [r] = await unit.apply(t, ACTOR, [
      { op: "upsertEntity", ...TALK, name: "Talk one", body },
    ]);
    talkId = r?.id as string;
    await writeChunks(t, spec, talkId, body, chunker, { segments });
  });
}

interface Claim {
  technique: string;
  quote: string;
}
const TECHNIQUES = ["mulching", "composting", "grafting"];
let failOn: string | null = null;
let calls = 0;
const extractor: Extractor<Claim> = {
  version: "techniques-v1",
  async propose(input) {
    calls++;
    if (failOn && input.text.toLowerCase().includes(failOn)) throw new Error("model down");
    const claims = TECHNIQUES.filter((t) => input.text.toLowerCase().includes(t)).map((t) => ({
      technique: t,
      // Spacing and case differ from the text on purpose.
      quote: input.text.split(".")[0]?.toUpperCase().replace(" ", "   ") as string,
    }));
    // A claim whose quote the text does not hold is dropped.
    claims.push({ technique: "pruning", quote: "Pruning is everything" });
    return { claims, usage: [{ model: "gen-1", input: 100, output: 20 }] };
  },
  quoteOf: (c) => c.quote,
  async verify(c) {
    return {
      accept: c.technique !== "grafting",
      usage: [{ model: "jev-1", input: 10, output: 1 }],
    };
  },
  toOps: (c) => [
    { op: "upsertEntity", kind: "technique", slug: c.technique, name: c.technique },
    {
      op: "relate",
      source: TALK,
      target: { kind: "technique", slug: c.technique },
      relType: "TEACHES",
    },
  ],
};

const metered: [string, number, number][] = [];
const counted: Record<string, number> = {};
const run = {
  meter: (m: string, i: number, o: number) => metered.push([m, i, o]),
  count: (k: string, n = 1) => {
    counted[k] = (counted[k] ?? 0) + n;
  },
};
const opts = { actor: ACTOR, limit: 50, maxAttempts: 2, backoffMs: () => 0, run };

const edges = () =>
  tx.sql.unsafe<{ slug: string; attrs: string }>(
    `SELECT t.slug, r.attrs::text AS attrs FROM ${T("relationships")} r
       JOIN ${T("entities")} t ON t.id = r.target_id WHERE r.archived_at IS NULL ORDER BY t.slug`,
  );

beforeAll(async () => {
  await tx.sql.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
  await tx.sql.unsafe(graphSchemaSql(spec));
  await tx.sql.unsafe(extractionSchemaSql(spec));
  await writeTalk(PARTS);
});

afterAll(async () => {
  await tx.sql.unsafe(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`);
  await db.close();
});

describe("extractDue", () => {
  test("generate, quote check, verify, then write each claim with its evidence", async () => {
    const r = await extractDue(tx, spec, unit, extractor, opts);
    expect(r).toMatchObject({
      due: 2,
      done: 2,
      failed: 0,
      proposed: 5,
      unquoted: 2,
      rejected: 1,
      accepted: 2,
    });
    const e = await edges();
    expect(e.map((x) => x.slug)).toEqual(["composting", "mulching"]);
    const attrs = JSON.parse(e[1]?.attrs as string);
    expect(attrs.extracted).toBe(true);
    const ev = attrs[`evidence:${talkId}:0`];
    expect(ev).toMatchObject({
      quote: expect.stringContaining("MULCHING"),
      quoteStart: 0,
      anchor: { start: 0, end: 95 },
      extractor: "techniques-v1",
      verified: true,
    });
    // Usage went onto the run: one proposal per chunk, one verify per quoted claim.
    expect(metered.filter((m) => m[0] === "gen-1")).toHaveLength(2);
    expect(metered.filter((m) => m[0] === "jev-1")).toHaveLength(3);
    expect(counted.extract_accepted).toBe(2);
  });

  test("a second pass finds nothing due", async () => {
    const before = calls;
    expect((await extractDue(tx, spec, unit, extractor, opts)).due).toBe(0);
    expect(calls).toBe(before);
    expect(await extractionCensus(tx.sql, spec, "techniques-v1")).toEqual({
      pending: 0,
      done: 2,
      failed: 0,
      dead: 0,
    });
  });

  test("failures retry after their wait, then die, and a redrive makes them due again", async () => {
    const v2 = { ...extractor, version: "techniques-v2" };
    failOn = "composting";
    const first = await extractDue(tx, spec, unit, v2, opts);
    expect(first).toMatchObject({ due: 2, done: 1, failed: 1, dead: 0 });
    const second = await extractDue(tx, spec, unit, v2, opts);
    expect(second).toMatchObject({ due: 1, failed: 0, dead: 1 });
    expect((await extractDue(tx, spec, unit, v2, opts)).due).toBe(0);
    const [row] = await tx.sql.unsafe<{ last_error: string; attempts: number }>(
      `SELECT last_error, attempts FROM ${T("extractions")} WHERE status = 'dead'`,
    );
    expect(row).toEqual({ last_error: "model down", attempts: 2 });
    expect((await extractionCensus(tx.sql, spec, "techniques-v2")).dead).toBe(1);
    failOn = null;
    expect(await redriveExtractions(tx.sql, spec, "techniques-v2")).toBe(1);
    expect(await extractDue(tx, spec, unit, v2, opts)).toMatchObject({ due: 1, done: 1 });
  });

  test("a changed text re-extracts and takes back evidence it no longer gives", async () => {
    await writeTalk([
      PARTS[0] as (typeof PARTS)[number],
      { text: "Weeding by hand, every week.", start: 40, end: 95 },
      PARTS[2] as (typeof PARTS)[number],
    ]);
    const r = await extractDue(tx, spec, unit, extractor, opts);
    expect(r.due).toBe(1);
    const e = await edges();
    const composting = JSON.parse(e.find((x) => x.slug === "composting")?.attrs as string);
    expect(Object.keys(composting).filter((k) => k.startsWith("evidence:"))).toEqual([]);
    const unsupported = await unsupportedClaimEdges(tx.sql, spec);
    expect(unsupported.map((u) => u.relType)).toEqual(["TEACHES"]);
    expect(unsupported).toHaveLength(1);
  });
});
