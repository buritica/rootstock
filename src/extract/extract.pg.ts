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
  WriteContentionError,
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
  name: "techniques",
  version: "v1",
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

/** Each active edge's evidence keys, by its target's slug. */
const evidenceKeys = async (): Promise<Record<string, string[]>> =>
  Object.fromEntries(
    (await edges()).map((e) => [
      e.slug,
      Object.keys(JSON.parse(e.attrs)).filter((k) => k.startsWith("evidence:")),
    ]),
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
    const ev = attrs[`evidence:techniques:${talkId}:0`];
    expect(ev).toMatchObject({
      quote: expect.stringContaining("MULCHING"),
      quoteStart: 0,
      anchor: { start: 0, end: 95 },
      extractor: "techniques",
      version: "v1",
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
    expect(await extractionCensus(tx.sql, spec, extractor)).toEqual({
      pending: 0,
      done: 2,
      failed: 0,
      dead: 0,
    });
  });

  test("failures retry after their wait, then die, and a redrive makes them due again", async () => {
    const v2 = { ...extractor, version: "v2" };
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
    expect((await extractionCensus(tx.sql, spec, v2)).dead).toBe(1);
    failOn = null;
    expect(await redriveExtractions(tx.sql, spec, v2)).toBe(1);
    expect(await extractDue(tx, spec, unit, v2, opts)).toMatchObject({ due: 1, done: 1 });
  });

  test("a changed text re-extracts and takes back evidence it no longer gives", async () => {
    await writeTalk([
      PARTS[0] as (typeof PARTS)[number],
      { text: "Weeding by hand, every week.", start: 40, end: 95 },
      PARTS[2] as (typeof PARTS)[number],
    ]);
    const r = await extractDue(tx, spec, unit, extractor, opts);
    // The shorter text is one chunk now.
    expect(r.due).toBe(1);
    const e = await edges();
    const composting = JSON.parse(e.find((x) => x.slug === "composting")?.attrs as string);
    expect(Object.keys(composting).filter((k) => k.startsWith("evidence:"))).toEqual([]);
    const unsupported = await unsupportedClaimEdges(tx.sql, spec);
    expect(unsupported.map((u) => u.relType)).toEqual(["TEACHES"]);
    expect(unsupported).toHaveLength(1);
  });

  test("two extractors over one graph keep their own state and evidence", async () => {
    await writeTalk(PARTS);
    await extractDue(tx, spec, unit, extractor, opts);
    const other: Extractor<Claim> = {
      ...extractor,
      name: "soil",
      propose: async (i) => ({
        claims: i.text.includes("soil") ? [{ technique: "soil", quote: "the soil" }] : [],
      }),
    };
    expect((await extractDue(tx, spec, unit, other, opts)).accepted).toBe(1);
    const keys = await evidenceKeys();
    expect(keys.mulching).toEqual([`evidence:techniques:${talkId}:0`]);
    expect(keys.soil).toEqual([`evidence:soil:${talkId}:0`]);
    expect((await extractDue(tx, spec, unit, extractor, opts)).due).toBe(0);
  });

  test("a document that got shorter takes back the evidence of its lost chunks", async () => {
    const tail: Extractor<Claim> = {
      ...extractor,
      name: "tail",
      propose: async (i) => ({
        claims: i.text.includes("Grafting") ? [{ technique: "budding", quote: "grafting" }] : [],
      }),
    };
    expect((await extractDue(tx, spec, unit, tail, opts)).accepted).toBe(1);
    expect((await evidenceKeys()).budding).toHaveLength(1);
    await writeTalk(PARTS.slice(0, 2));
    expect(await extractDue(tx, spec, unit, tail, opts)).toMatchObject({ due: 0, lost: 1 });
    expect((await evidenceKeys()).budding).toEqual([]);
    expect((await extractDue(tx, spec, unit, tail, opts)).lost).toBe(0);
  });

  test("an edge something else made gets evidence, and is never listed as unsupported", async () => {
    await tx.begin((t) =>
      unit.apply(t, "a-person", [
        { op: "upsertEntity", kind: "technique", slug: "shading", name: "Shading" },
        {
          op: "relate",
          source: TALK,
          target: { kind: "technique", slug: "shading" },
          relType: "TEACHES",
        },
      ]),
    );
    const shade = (version: string, on: boolean): Extractor<Claim> => ({
      ...extractor,
      name: "shade",
      version,
      propose: async (i) => ({
        claims: on && i.idx === 0 ? [{ technique: "shading", quote: "soil cool" }] : [],
      }),
    });
    await extractDue(tx, spec, unit, shade("v1", true), opts);
    expect((await evidenceKeys()).shading).toHaveLength(1);
    await extractDue(tx, spec, unit, shade("v2", false), opts);
    expect((await evidenceKeys()).shading).toEqual([]);
    const [edge] = await tx.sql.unsafe<{ id: string }>(
      `SELECT r.id FROM ${T("relationships")} r JOIN ${T("entities")} t ON t.id = r.target_id WHERE t.slug = 'shading'`,
    );
    const listed = (await unsupportedClaimEdges(tx.sql, spec)).map((u) => u.id);
    expect(listed).not.toContain(edge?.id);
  });

  test("a text that changes, or a chunk that goes, during the model call writes nothing", async () => {
    const before = await evidenceKeys();
    const during = (name: string, then: () => Promise<void>, fails: boolean): Extractor<Claim> => ({
      ...extractor,
      name,
      propose: async () => {
        await then();
        if (fails) throw new Error("model down");
        return { claims: [{ technique: "late", quote: "the" }] };
      },
    });
    const one = { ...opts, limit: 1 };
    const edit = () => writeTalk([{ text: "The text is new.", start: 0, end: 5 }]);
    expect(await extractDue(tx, spec, unit, during("edit", edit, false), one)).toMatchObject({
      due: 1,
      done: 0,
      moved: 1,
      accepted: 0,
    });
    const drop = () => tx.sql.unsafe(`DELETE FROM ${T("chunks")}`).then(() => {});
    expect(await extractDue(tx, spec, unit, during("drop", drop, true), one)).toMatchObject({
      due: 1,
      failed: 0,
      moved: 1,
    });
    expect(Object.keys(await evidenceKeys())).toEqual(Object.keys(before));
    await writeTalk(PARTS);
  });

  test("a verify failure stops the chunk's other calls; the attempt is stored, then heard", async () => {
    const heard: string[] = [];
    let verified = 0;
    const broken: Extractor<Claim> = {
      ...extractor,
      name: "broken",
      propose: async (i) => ({
        claims: ["a", "b", "c"].map((t) => ({ technique: t, quote: i.text.slice(0, 5) })),
      }),
      verify: async () => {
        verified++;
        // Upstream text with a NUL, which Postgres text cannot hold.
        throw new Error("judge\0 down");
      },
    };
    const r = await extractDue(tx, spec, unit, broken, {
      ...opts,
      limit: 1,
      verifyConcurrency: 1,
      onError: (c, e) => heard.push(`${c.idx}:${e.message}`),
    });
    expect(r).toMatchObject({ due: 1, failed: 1, proposed: 0, unquoted: 0 });
    expect(verified).toBe(1);
    expect(heard).toEqual(["0:judge\0 down"]);
    const [row] = await tx.sql.unsafe<{ last_error: string }>(
      `SELECT last_error FROM ${T("extractions")} WHERE extractor = 'broken'`,
    );
    expect(row?.last_error).toBe("judge down");
    // An empty list narrows to nothing; it is not "every entity".
    expect(await redriveExtractions(tx.sql, spec, broken, { entityIds: [] })).toBe(0);
    expect(await redriveExtractions(tx.sql, spec, broken, { entityIds: [talkId] })).toBe(1);
  });

  test("a write that loses its lock wait is tried again without paying for the model twice", async () => {
    const contended = (losses: number): typeof unit => ({
      ...unit,
      apply: async (t, actor, ops) => {
        if (losses-- > 0) throw new WriteContentionError("held", "55P03");
        return unit.apply(t, actor, ops);
      },
    });
    const one = { ...opts, limit: 1 };
    const before = calls;
    const held = { ...extractor, name: "held" };
    expect(await extractDue(tx, spec, contended(2), held, one)).toMatchObject({ done: 1 });
    expect(calls).toBe(before + 1);
    const stuck = { ...extractor, name: "stuck" };
    expect(await extractDue(tx, spec, contended(9), stuck, one)).toMatchObject({ failed: 1 });
  });

  test("an edge type the vocabulary no longer has does not stop the pass", async () => {
    const old = { ...extractor, name: "old" };
    await extractDue(tx, spec, unit, old, opts);
    const held = async () =>
      Object.values(await evidenceKeys())
        .flat()
        .filter((k) => k.startsWith("evidence:old:")).length;
    const before = await held();
    expect(before).toBeGreaterThan(0);
    const { vocabulary: v } = spec;
    const narrower = {
      ...spec,
      vocabulary: { ...v, edges: v.edges.filter((e) => e !== "TEACHES") },
    };
    const narrow = writeUnit(narrower, { audit: true, lockTimeoutMs: 2_000 });
    const silent = { ...old, version: "v2", propose: async () => ({ claims: [] }) };
    const reread = await extractDue(tx, narrower, narrow, silent, opts);
    expect(reread).toMatchObject({ due: 2, done: 2 });
    await writeTalk(PARTS.slice(2));
    expect(await extractDue(tx, narrower, narrow, silent, opts)).toMatchObject({ lost: 0 });
    expect(await held()).toBe(before);
    await writeTalk(PARTS);
  });

  test("kinds narrows the pass, and an empty list is none", async () => {
    const kinds = { ...extractor, name: "kinds" };
    const due = async (k: string[]) =>
      (await extractDue(tx, spec, unit, kinds, { ...opts, kinds: k })).due;
    expect(await due([])).toBe(0);
    expect(await due(["technique"])).toBe(0);
    expect(await due(["artifact"])).toBe(2);
  });

  test("bad options and names are refused before any call", async () => {
    const run = (o: object, e: object = {}) =>
      extractDue(tx, spec, unit, { ...extractor, ...e }, { ...opts, ...o });
    for (const k of ["limit", "maxAttempts", "concurrency", "verifyConcurrency"])
      expect(run({ [k]: 0 })).rejects.toThrow(`extractDue: ${k}`);
    expect(run({}, { name: "a:b" })).rejects.toThrow(/bad extractor name/);
    expect(run({}, { version: "" })).rejects.toThrow(/empty extractor version/);
  });
});
