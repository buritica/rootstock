/**
 * The default MCP tool pack (target §7): search, read, neighborhood,
 * context pack, resolve and history over the target graph, each one a plain
 * function first and a registered tool second. Every answer is one
 * envelope: the tool's own fields, then `citations`, `coverage`, `truncated`,
 * `untrusted` and an `app` area that only the app's extensions write.
 *
 * An app extends a tool at five levels: configure (prefix, which tools,
 * limits, descriptions); add inputs; add outputs (into `app` only); pipeline
 * strategies on search (rewrite, extra legs, filter, rerank); wrap or replace
 * (the plain functions). The envelope's core fields keep their meaning
 * whatever an extension does; `checkEnvelope` is the conformance check.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Sql } from "../db/index.ts";
import type { Embedder } from "../graph/chunks.ts";
import type { GraphLegInput } from "../graph/legs.ts";
import { contextPack, neighborhood } from "../graph/neighborhood.ts";
import {
  type Citation,
  citationsFor,
  fuse,
  type Hit,
  history,
  RESOLVE_CANDIDATES,
  readEntity,
  resolve,
  type SearchOptions,
  type SearchResult,
  search,
} from "../graph/read.ts";
import { type GraphSpec, table } from "../graph/schema.ts";
import { sha256Hex } from "../hash/index.ts";
import { saysIncomplete } from "../retrieval/by-document.ts";
import {
  checkDocumentPolicy,
  type DocumentPolicy,
  type DocumentTextRow,
  documentText,
  type Fragment,
  type Leg,
  type LegSide,
  type LegStrategy,
  pageOf,
  pickDocuments,
  runLegs,
  sql,
  type Trusted,
  trusted,
} from "../retrieval/index.ts";
import { checkPrefix } from "./contract.ts";
import {
  type CitationLimits,
  checkEnvelope,
  type Envelope,
  type EnvelopeTier,
  shapeCitations,
  UNTRUSTED_NOTICE,
  untrusted,
} from "./envelope.ts";
import { withSourceDates } from "./source-date.ts";

export {
  type AnswerContract,
  answerContract,
  type ContractForm,
  type ContractOptions,
  contractHeader,
  contractInstructions,
  declaresContract,
} from "./contract.ts";
export {
  type CheckOptions,
  type CitationLimits,
  checkEnvelope,
  DEFAULT_CITATION_LIMITS,
  type Envelope,
  type EnvelopeTier,
  emptyEnvelope,
  GUIDANCE_MAX_BYTES,
  isObject,
  type Json,
  type JsonObject,
  RESERVED_NAMES,
  shapeCitations,
  type ToolCitation,
  UNTRUSTED_NOTICE,
  type Untrusted,
  untrusted,
  valuesAt,
  wireObject,
} from "./envelope.ts";

export const TOOL_NAMES = [
  "search",
  "read",
  "neighborhood",
  "context_pack",
  "resolve",
  "history",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Pack descriptions. A change is measured like a ranking change, so the pack hashes them. */
export const DESCRIPTIONS: Readonly<Record<ToolName, string>> = Object.freeze({
  search:
    "Find records and entities by words or a question. Returns one ranked list per leg (`legs`), a fused list (`fused`), `lexicalMode` (any = no record matched every word, a weaker signal) and `coverage` (how much of the corpus has vectors).",
  read: "Read one entity by kind and slug: its name, description, body and sources. A long body comes in pages: pass `page.nextOffset` as `offset` to read on, and start over if `entity.updatedAt` changed between pages.",
  neighborhood: "The entities one or two edges from an entity, and the edges between them.",
  context_pack: "One entity with its body (cut to a limit), its direct neighbors and its sources.",
  resolve:
    "Is this name a known entity? Exact matches only (slug, name, alias); an ambiguous name returns candidates and no match.",
  history: "What changed on an entity, newest first: who, what and when.",
});

/** Added to search's description when the pack hands back whole documents (`PackDeps.documents`). */
export const DOCUMENTS_NOTE =
  " `documents` holds the text of short results and of the top results, in rank order: read it there before calling read. One with `whole` false is cut: pass its `nextOffset` as read's `offset` to read on.";

/** The hash of a set of descriptions, logged with every eval run so a description change shows. */
export function descriptionsVersion(d: Readonly<Record<string, string>>): string {
  const keys = Object.keys(d).sort();
  return sha256Hex(JSON.stringify(keys.map((k) => [k, d[k]]))).slice(0, 12);
}

export interface PackDeps {
  readonly sql: Sql;
  readonly spec: GraphSpec;
  readonly embedder: Embedder | null;
  /** Hears a query the search could not embed (it answers lexically); log it. */
  readonly onEmbedError?: (error: unknown) => void;
  /** Nearest vectors `search` takes before its filters (`SearchOptions.candidates`). */
  readonly candidates?: SearchOptions["candidates"];
  readonly limits: {
    readonly searchMax: number;
    readonly bodyMaxChars: number;
    readonly neighborhoodMaxNodes: number;
    readonly historyMax: number;
  };
  /** Caps on each answer's citations (default 3 per entity, 50 in all; an entity's first is never cut). */
  readonly citations?: CitationLimits;
  /** The app's untrusted-content notice (default rootstock's). */
  readonly notice?: string;
  /**
   * Each citation's `sourceDate`: a trusted SQL expression over its entity's
   * row (alias `e`), such as `` sql`e.attrs->>'updated_at'` ``. Read it as
   * text: a cast that fails on one row fails the call. A value that is not a
   * date answers null. Costs one read per answer that cites. Absent: no key.
   */
  readonly sourceDateOf?: Fragment | Trusted;
  /**
   * Whole documents in search answers (off by default): a fused hit whose
   * body is at most `wholeBelowChars` comes back whole in `documents`, the
   * first `fullTopN` fused hits come back too (a long body as its first
   * `limits.bodyMaxChars`, with the `nextOffset` to read on), all within
   * `budgetChars`. Set the budget: without one an answer can hold every hit's
   * text. `wholeBelowChars` cannot exceed `limits.bodyMaxChars`. Search's
   * default description gains {@link DOCUMENTS_NOTE}; an app with its own
   * description adds it itself.
   */
  readonly documents?: DocumentPolicy;
}

/** Pipeline strategies for search: the open steps. Order: rewrite, legs, filter, fuse, rerank. */
export interface SearchStrategies {
  rewrite?(query: string, app: Readonly<Record<string, unknown>>): string;
  /**
   * More ranked lists, by name. A plain list reports `truncated: false`; a
   * `Leg` (`{ items, truncated }`) reports its own cut. `core` carries the
   * call's kind filter: a leg that ignores it answers kinds nobody asked for.
   */
  extraLegs?(
    query: string,
    app: Readonly<Record<string, unknown>>,
    core: { readonly kinds?: readonly string[] },
  ): Promise<Readonly<Record<string, readonly Hit[] | Leg<Hit>>>>;
  filter?(hit: Hit, app: Readonly<Record<string, unknown>>): boolean;
  rerank?(query: string, fused: readonly Hit[]): Promise<readonly Hit[]>;
}

/** A tool's answer as the extension hooks see it: its own fields beside the envelope's. */
export type ToolResult = Readonly<Record<string, unknown>>;

export interface ToolExtension {
  /** Extra inputs, delivered to strategies and `appFields` as `app`. Core inputs cannot be redefined. */
  readonly inputs?: Readonly<Record<string, z.ZodType>>;
  /** Fills the envelope's `app` area. */
  readonly appFields?: (
    result: ToolResult,
    app: Readonly<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Search only. */
  readonly strategies?: SearchStrategies;
  /** Replaces the core function; the envelope is still checked. */
  readonly replace?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly description?: string;
}

/** The envelope of a pack answer: citations shaped in `entityOrder`, their cut reported in `truncated.citations`. */
const env = (
  d: PackDeps,
  citations: readonly Citation[],
  entityOrder: readonly string[],
  truncated: Record<string, boolean>,
  fields: string[],
  coverage: Envelope["coverage"] = null,
): Envelope => {
  const shaped = shapeCitations(citations, entityOrder, d.citations);
  return {
    citations: shaped.citations,
    coverage,
    truncated: { ...truncated, citations: shaped.cut },
    untrusted: untrusted(fields, d.notice ?? UNTRUSTED_NOTICE),
  };
};

/** The entities' citations, with their `sourceDate` when the app supplies one. */
const citationsOf = async (d: PackDeps, ids: readonly string[]) =>
  withSourceDates(d, await citationsFor(d.sql, d.spec, ids));

/** A not-found answer: the registered tool turns it into an `isError` answer (E5). */
const notFound = (d: PackDeps) => env(d, [], [], {}, []);

/** The legs `search` itself runs; an extension's extra legs take other names. */
const CORE_LEGS: readonly string[] = ["entities", "passages", "vector"];

/**
 * One leg over the pack's database as search's `extraLegs` strategy, which
 * has no database handle of its own. Made for the pooling leg
 * (`graphPoolLeg`), and any leg on `GraphLegInput` whose rows are hits works.
 * The list is cut to `limit` and says whether it was, or whether the leg's
 * side calls it incomplete (`vectorLeg`, `perDocument`); it is fused, filtered
 * and cited like every other leg. A leg that did not run adds no list.
 * Fields a row has beyond `Hit` (`pooledFrom`) are in this leg's list; the
 * fused list has them only for a document no earlier leg found. The leg runs
 * after the core legs, and its error fails the search.
 */
export function poolExtraLeg(
  db: Sql,
  leg: LegStrategy<GraphLegInput, Hit, LegSide>,
  o: { readonly name?: string; readonly limit: number },
): NonNullable<SearchStrategies["extraLegs"]> {
  const name = o.name ?? "entity_pool";
  if (CORE_LEGS.includes(name)) throw new Error(`poolExtraLeg: "${name}" is a core leg`);
  if (name === "citations") throw new Error('poolExtraLeg: "citations" is the citation cut\'s key');
  if (!/^[a-z_]\w*$/i.test(name)) throw new Error(`poolExtraLeg: bad name "${name}"`);
  if (!Number.isInteger(o.limit) || o.limit < 1)
    throw new Error(`poolExtraLeg: limit must be a positive integer, got ${o.limit}`);
  return async (query, _app, { kinds }) => {
    const ctx: GraphLegInput = { db, query, ...(kinds ? { kinds } : {}) };
    const answer = (await runLegs(ctx, { [name]: leg }, { limit: o.limit }))[name];
    if (!answer) return {};
    const truncated = answer.truncated || saysIncomplete(answer.side);
    return { [name]: { items: answer.items, truncated } };
  };
}

// --- the plain functions -----------------------------------------------------

/** Refuses an app leg whose name is a core leg's, or a key `truncated` keeps for something else. */
function checkExtraLegs(names: readonly string[], core: object, documents: boolean): void {
  for (const k of names) {
    if (Object.hasOwn(core, k) || CORE_LEGS.includes(k))
      throw new Error(`search: extra leg "${k}" would replace a core leg`);
    // Each leg gets a key in `truncated`, where `citations` is the citation cut's.
    if (k === "citations")
      throw new Error('search: extra leg "citations" would collide with truncated.citations');
    // `truncated` has one key per list, and the whole documents take this one.
    if (documents && k === "documents")
      throw new Error(`search: extra leg "documents" is taken while PackDeps.documents is set`);
  }
}

/** The core lists and the extension's, under names of their own, each with its cut. */
function withExtraLegs(
  d: PackDeps,
  core: SearchResult,
  extra: Awaited<ReturnType<NonNullable<SearchStrategies["extraLegs"]>>>,
) {
  checkExtraLegs(Object.keys(extra), core.legs, Boolean(d.documents));
  const legs: Record<string, readonly Hit[]> = { ...core.legs };
  const truncated: Record<string, boolean> = { ...core.truncated };
  for (const [k, leg] of Object.entries(extra)) {
    const answer = "items" in leg ? leg : { items: leg, truncated: false };
    legs[k] = answer.items;
    truncated[k] = answer.truncated;
  }
  return { legs, truncated };
}

export async function searchTool(
  d: PackDeps,
  input: { query: string; kinds?: string[]; limit?: number },
  strategies: SearchStrategies = {},
  app: Readonly<Record<string, unknown>> = {},
) {
  const limit = Math.min(input.limit ?? 10, d.limits.searchMax);
  const query = strategies.rewrite ? strategies.rewrite(input.query, app) : input.query;
  const r = await search(d.sql, d.spec, query, {
    limit,
    embedder: d.embedder,
    ...(d.onEmbedError ? { onEmbedError: d.onEmbedError } : {}),
    ...(d.candidates ? { candidates: d.candidates } : {}),
    ...(input.kinds ? { kinds: input.kinds } : {}),
  });
  const extra = strategies.extraLegs
    ? await strategies.extraLegs(query, app, input.kinds ? { kinds: input.kinds } : {})
    : {};
  const { legs, truncated } = withExtraLegs(d, r, extra);
  if (strategies.filter) {
    const keep = strategies.filter;
    for (const k of Object.keys(legs)) legs[k] = (legs[k] ?? []).filter((h) => keep(h, app));
  }
  let fused: readonly Hit[] = fuse(legs, limit);
  if (strategies.rerank) fused = (await strategies.rerank(query, fused)).slice(0, limit);
  const docs = d.documents ? await documentsFor(d, d.documents, fused) : null;
  // Fused hits are cited first, so a citation cap falls on the legs' tail.
  const ids = [...new Set([...fused, ...Object.values(legs).flat()].map((h) => h.entityId))];
  if (docs) truncated.documents = docs.cut;
  return {
    query,
    legs,
    fused,
    lexicalMode: r.lexicalMode,
    ...(docs ? { documents: docs.documents } : {}),
    ...env(
      d,
      await citationsOf(d, ids),
      ids,
      truncated,
      [
        "legs.*[].name",
        "legs.*[].slug",
        "legs.*[].passage.text",
        "fused[].name",
        "fused[].slug",
        "fused[].passage.text",
        ...(docs ? ["documents[].name", "documents[].slug", "documents[].text"] : []),
        "citations[].nativeId",
        "citations[].url",
      ],
      r.coverage,
    ),
  };
}

/** A search's fused hits as whole documents, by the pack's policy (`PackDeps.documents`). */
async function documentsFor(d: PackDeps, policy: DocumentPolicy, fused: readonly Hit[]) {
  const maxChars = d.limits.bodyMaxChars;
  checkDocumentPolicy(policy, maxChars);
  if (fused.length === 0) return { documents: [], cut: false };
  const statement = documentText({
    from: sql`${trusted(table(d.spec, "entities"))} e`,
    key: sql`e.id`,
    keyType: "uuid",
    body: sql`e.body`,
    where: sql`e.archived_at IS NULL`,
    keys: fused.map((h) => h.entityId),
    maxChars,
    only: { firstN: policy.fullTopN ?? 0, wholeBelowChars: policy.wholeBelowChars },
  });
  const rows = await d.sql.unsafe<DocumentTextRow>(statement.text, [...statement.params]);
  const picked = pickDocuments(
    rows.map((r) => ({ key: String(r.key), length: Number(r.length), text: r.text })),
    policy,
  );
  const hit = new Map(fused.map((h) => [h.entityId, h]));
  return {
    cut: picked.cut,
    documents: picked.documents.map(({ key, ...doc }) => {
      const h = hit.get(key) as Hit;
      return { entityId: key, kind: h.kind, slug: h.slug, name: h.name, ...doc };
    }),
  };
}

export async function readTool(
  d: PackDeps,
  input: { kind: string; slug: string; offset?: number },
) {
  const offset = input.offset ?? 0;
  const found = await readEntity(d.sql, d.spec, input, {
    bodyWindow: { offset, maxChars: d.limits.bodyMaxChars },
  });
  if (!found) return { entity: null, ...notFound(d) };
  const { bodyLength, ...e } = found;
  const page = pageOf({ length: bodyLength ?? 0, text: e.body }, offset);
  return {
    entity: e,
    page,
    ...env(
      d,
      await citationsOf(d, [e.id]),
      [e.id],
      { body: offset > 0 || page.nextOffset !== null },
      ["entity.slug", "entity.name", "entity.description", "entity.body", "entity.attrs"],
    ),
  };
}

export async function neighborhoodTool(
  d: PackDeps,
  input: { kind: string; slug: string; depth?: 1 | 2 },
) {
  const e = await readEntity(d.sql, d.spec, input);
  if (!e) return { neighborhood: null, ...notFound(d) };
  const n = await neighborhood(d.sql, d.spec, e.id, {
    depth: input.depth ?? 1,
    maxNodes: d.limits.neighborhoodMaxNodes,
  });
  return {
    neighborhood: n,
    ...env(
      d,
      await citationsOf(
        d,
        n.nodes.map((x) => x.id),
      ),
      n.nodes.map((x) => x.id),
      { nodes: n.truncated },
      [
        "neighborhood.nodes[].name",
        "neighborhood.nodes[].slug",
        "neighborhood.edges[].role",
        "neighborhood.edges[].attrs",
      ],
    ),
  };
}

export async function contextPackTool(d: PackDeps, input: { kind: string; slug: string }) {
  const p = await contextPack(d.sql, d.spec, input, {
    maxBodyChars: d.limits.bodyMaxChars,
    maxNodes: d.limits.neighborhoodMaxNodes,
  });
  if (!p) return { pack: null, ...notFound(d) };
  const { citations, ...pack } = p;
  return {
    pack,
    ...env(
      d,
      await withSourceDates(d, citations),
      [p.entity.id],
      { body: p.bodyTruncated, nodes: p.neighborhood.truncated },
      [
        "pack.entity.slug",
        "pack.entity.name",
        "pack.entity.description",
        "pack.entity.body",
        "pack.entity.attrs",
        "pack.neighborhood.nodes[].slug",
        "pack.neighborhood.nodes[].name",
        "pack.neighborhood.edges[].role",
        "pack.neighborhood.edges[].attrs",
      ],
    ),
  };
}

export async function resolveTool(
  d: PackDeps,
  input: { kind: string; name: string; slug?: string },
) {
  const r = await resolve(d.sql, d.spec, input);
  // `resolve` reads at most RESOLVE_CANDIDATES + 1 rows per tier: the extra one says the list was cut.
  const cut = r.candidates.length > RESOLVE_CANDIDATES;
  return {
    ...r,
    candidates: r.candidates.slice(0, RESOLVE_CANDIDATES),
    ...env(d, [], [], { candidates: cut }, [
      "match.slug",
      "candidates[].slug",
      "candidates[].name",
    ]),
  };
}

export async function historyTool(d: PackDeps, input: { kind: string; slug: string }) {
  const e = await readEntity(d.sql, d.spec, input);
  if (!e) return { entries: null, ...notFound(d) };
  const entries = await history(d.sql, d.spec, e.id, d.limits.historyMax + 1);
  return {
    entries: entries.slice(0, d.limits.historyMax),
    ...env(d, [], [], { entries: entries.length > d.limits.historyMax }, ["entries[].summary"]),
  };
}

// --- registration ------------------------------------------------------------

/** The envelope part of every output schema: typed; the tool's own part stays loose (E6). */
export const ENVELOPE_SCHEMA = {
  citations: z.array(
    z.looseObject({
      entityId: z.string(),
      surface: z.string(),
      nativeId: z.string(),
      url: z.string().nullable(),
      snapshotAsOf: z.string().nullable(),
      ingestedAt: z.string(),
      sourceDate: z.string().nullable().optional(),
    }),
  ),
  coverage: z.record(z.string(), z.union([z.number(), z.boolean(), z.null()])).nullable(),
  truncated: z.record(z.string(), z.boolean()),
  untrusted: z.object({ fields: z.array(z.string()), notice: z.string().min(1) }),
  guidance: z.string().nullable().optional(),
  app: z.record(z.string(), z.unknown()).optional(),
};

/** The tier each tool's answer is checked at: resolve and history read keys, not content (target §7). */
const TIER: Partial<Record<ToolName, EnvelopeTier>> = {
  resolve: "untrusted",
  history: "untrusted",
};

/** The envelope part of a tool's output schema at its tier: the untrusted tier may leave out the retrieval fields. */
const envelopeSchema = (tier: EnvelopeTier) =>
  tier === "full"
    ? ENVELOPE_SCHEMA
    : {
        ...ENVELOPE_SCHEMA,
        citations: ENVELOPE_SCHEMA.citations.optional(),
        coverage: ENVELOPE_SCHEMA.coverage.optional(),
        truncated: ENVELOPE_SCHEMA.truncated.optional(),
      };

/** The field a not-found answer leaves null, per tool. */
const SUBJECT: Partial<Record<ToolName, string>> = {
  read: "entity",
  neighborhood: "neighborhood",
  context_pack: "pack",
  history: "entries",
};

const ENTITY_KEY = { kind: z.string().min(1).max(40), slug: z.string().min(1).max(200) };

const INPUTS: Record<ToolName, Record<string, z.ZodType>> = {
  search: {
    query: z.string().min(1).max(500),
    kinds: z.array(z.string()).max(20).optional(),
    limit: z.number().int().positive().max(50).optional(),
  },
  read: { ...ENTITY_KEY, offset: z.number().int().min(0).max(100_000_000).optional() },
  neighborhood: { ...ENTITY_KEY, depth: z.union([z.literal(1), z.literal(2)]).optional() },
  context_pack: ENTITY_KEY,
  resolve: {
    kind: z.string().min(1).max(40),
    name: z.string().min(1).max(300),
    slug: z.string().max(200).optional(),
  },
  history: ENTITY_KEY,
};

const OUTPUTS: Record<ToolName, Record<string, z.ZodType>> = {
  search: {
    query: z.string(),
    legs: z.record(z.string(), z.array(z.unknown())),
    fused: z.array(z.unknown()),
    lexicalMode: z.record(z.string(), z.string()),
    documents: z
      .array(
        z.looseObject({
          entityId: z.string(),
          kind: z.string(),
          slug: z.string(),
          name: z.string(),
          text: z.string(),
          length: z.number(),
          whole: z.boolean(),
          nextOffset: z.number().nullable(),
        }),
      )
      .optional(),
  },
  read: {
    entity: z.unknown(),
    page: z
      .object({
        offset: z.number(),
        chars: z.number(),
        length: z.number(),
        nextOffset: z.number().nullable(),
      })
      .optional(),
  },
  neighborhood: { neighborhood: z.unknown() },
  context_pack: { pack: z.unknown() },
  resolve: { match: z.unknown(), method: z.string().nullable(), candidates: z.array(z.unknown()) },
  history: { entries: z.unknown() },
};

const CORE: Record<
  ToolName,
  (
    d: PackDeps,
    input: never,
    s?: SearchStrategies,
    app?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>
> = {
  search: searchTool,
  read: readTool,
  neighborhood: neighborhoodTool,
  context_pack: contextPackTool,
  resolve: resolveTool,
  history: historyTool,
};

export interface PackOptions {
  /** `<prefix>_<tool>`: the app's namespace. */
  readonly prefix: string;
  /** Which pack tools to register. */
  readonly tools: readonly ToolName[];
  readonly deps: PackDeps;
  readonly extend?: Partial<Record<ToolName, ToolExtension>>;
  /** The answer contract the app serves or declares; its version comes back as `contractVersion`. */
  readonly contract?: { readonly version: string };
  /**
   * The answer's `guidance`: one line the app's server wrote for this result,
   * or null or undefined for none. Never build it from ingested text.
   */
  readonly guidance?: (tool: ToolName, result: ToolResult) => string | null | undefined;
  /**
   * Hears an answer that broke the envelope; the handler still returns it.
   * Pass the app's logger in production. Without it the call fails, which is
   * what tests want. The listener does not make every broken answer
   * servable: the MCP SDK then checks the answer against the tool's output
   * schema, which types the envelope, so a wrong-shaped envelope field
   * (citations, coverage, truncated, untrusted, guidance, app) is heard here and the
   * call still fails, as the SDK's output validation error. Only problems
   * that schema cannot see are served: a malformed untrusted path, one whose
   * top-level key the answer lacks, or a `guidance` that is too long.
   */
  readonly onEnvelopeViolation?: (tool: string, problems: readonly string[]) => void;
}

/** A tool's result with the parts the app adds: its `app` fields, then its `guidance`. */
async function withAppParts(
  o: PackOptions,
  tool: ToolName,
  result: ToolResult,
  app: Parameters<NonNullable<ToolExtension["appFields"]>>[1],
): Promise<ToolResult> {
  const ext = o.extend?.[tool];
  const answer = ext?.appFields ? { ...result, app: await ext.appFields(result, app) } : result;
  const guidance = o.guidance?.(tool, answer);
  return guidance === undefined ? answer : { ...answer, guidance };
}

type Registrar = {
  registerTool(
    name: string,
    config: Record<string, unknown>,
    cb: (args: Record<string, unknown>) => Promise<unknown>,
  ): unknown;
};

/**
 * Registers the chosen pack tools on `server` (inside `serve`'s
 * `registerTools`). Every tool declares an output schema, returns
 * structured content, and is annotated read-only.
 */
export function registerGraphTools(
  server: McpServer,
  o: PackOptions,
): { names: string[]; descriptionsVersion: string; contractVersion?: string } {
  checkPrefix("registerGraphTools", o.prefix);
  // A bad document policy fails at registration, not on the first search.
  if (o.deps.documents) checkDocumentPolicy(o.deps.documents, o.deps.limits.bodyMaxChars);
  const reg = server as unknown as Registrar;
  const names: string[] = [];
  const descriptions: Record<string, string> = {};
  for (const tool of o.tools) {
    const ext = o.extend?.[tool] ?? {};
    if (ext.strategies && tool !== "search")
      throw new Error(`registerGraphTools: strategies apply to search only, not ${tool}`);
    const core = INPUTS[tool];
    for (const k of Object.keys(ext.inputs ?? {})) {
      if (Object.hasOwn(core, k))
        throw new Error(`registerGraphTools: ${tool} input "${k}" is a core input`);
    }
    const name = `${o.prefix}_${tool}`;
    const description =
      ext.description ??
      (tool === "search" && o.deps.documents
        ? DESCRIPTIONS.search + DOCUMENTS_NOTE
        : DESCRIPTIONS[tool]);
    descriptions[name] = description;
    reg.registerTool(
      name,
      {
        description,
        inputSchema: z.object({ ...core, ...(ext.inputs ?? {}) }),
        outputSchema: z.looseObject({ ...OUTPUTS[tool], ...envelopeSchema(TIER[tool] ?? "full") }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        const app = Object.fromEntries(Object.keys(ext.inputs ?? {}).map((k) => [k, args[k]]));
        const coreArgs = Object.fromEntries(
          Object.keys(core)
            .filter((k) => args[k] !== undefined)
            .map((k) => [k, args[k]]),
        );
        const result = ext.replace
          ? await ext.replace(args)
          : await CORE[tool](o.deps, coreArgs as never, ext.strategies, app);
        const subject = SUBJECT[tool];
        if (subject !== undefined && result[subject] === null)
          return {
            // serve's labeled-error shape: content[0] is JSON on every answer.
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: `${String(args.kind)}/${String(args.slug)} not found`,
                }),
              },
            ],
            isError: true,
          };
        const answer = await withAppParts(o, tool, result, app);
        const problems = checkEnvelope(answer, { tier: TIER[tool] ?? "full" });
        if (problems.length > 0) {
          if (!o.onEnvelopeViolation)
            throw new Error(`${name}: envelope broken (${problems.join("; ")})`);
          o.onEnvelopeViolation(name, problems);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(answer) }],
          structuredContent: answer,
        };
      },
    );
    names.push(name);
  }
  return {
    names,
    descriptionsVersion: descriptionsVersion(descriptions),
    ...(o.contract ? { contractVersion: o.contract.version } : {}),
  };
}
