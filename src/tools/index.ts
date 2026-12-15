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
import { contextPack, neighborhood } from "../graph/neighborhood.ts";
import {
  type Hit,
  history,
  RESOLVE_CANDIDATES,
  readEntity,
  resolve,
  type SearchOptions,
} from "../graph/read.ts";
import type { GraphSpec } from "../graph/schema.ts";
import { sha256Hex } from "../hash/index.ts";
import {
  checkDocumentPolicy,
  type DocumentPolicy,
  type Fragment,
  type Leg,
  pageOf,
  type Trusted,
} from "../retrieval/index.ts";
import { type AnchorLink, type AnchorTokens, tokenNames } from "./anchor-link.ts";
import { citationsOf, env } from "./answer.ts";
import { checkPrefix } from "./contract.ts";
import {
  type CitationLimits,
  checkEnvelope,
  type EnvelopeTier,
  type JsonObject,
} from "./envelope.ts";
import { type AppliedFilters, checkFilterNames, type SearchFilter } from "./filters.ts";
import {
  PAGING_INPUTS,
  PAGING_NOTE,
  PAGING_OUTPUTS,
  type PagingOptions,
  pagingPolicy,
  SearchRefusedError,
} from "./paging.ts";
import { searchTool } from "./search.ts";
import { withSourceFacts } from "./source-date.ts";

export {
  type AnchorLink,
  type AnchorTokens,
  linkPassages,
  mediaFragmentLink,
  pageLink,
  perEntityTemplateLink,
  templateLink,
} from "./anchor-link.ts";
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
export {
  type AppliedFilters,
  dateRangeFilter,
  type SearchFilter,
  surfaceFilter,
} from "./filters.ts";
export {
  PAGING_NOTE,
  type PagingOptions,
  type SearchCount,
  type SearchPage,
  SearchRefusedError,
} from "./paging.ts";
export { poolExtraLeg, type SearchInput, searchTool } from "./search.ts";
export { type PackSkillOptions, packSkillFiles } from "./skill.ts";
export {
  oneLineAuthor,
  SOURCE_AUTHOR_MAX_CHARS,
  type SourceFactsDeps,
  sourceFactFields,
  withSourceFacts,
} from "./source-date.ts";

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
   * Each citation's `sourceAuthor`: a trusted SQL expression over its
   * entity's row (alias `e`), such as `` sql`e.attrs->>'author'` ``, giving
   * who wrote or owns the record as the source names them. Answered as one
   * line of at most 200 characters, or null; it is the source's own text, so
   * every answer lists `citations[].sourceAuthor` as untrusted. A value that
   * is not a string comes back as its text (write `->>` for text). Read with
   * `sourceDateOf` in one statement, so an expression that errors fails every
   * citing answer. Absent: no key.
   */
  readonly sourceAuthorOf?: Fragment | Trusted;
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
  /**
   * Search in pages (off by default): `offset` and `count` inputs, `page` and
   * `count` in the answer, and a `guidance` line. Every search then reads
   * `maxDepth` rows per leg, so the first page can rank differently from an
   * unpaged search: measure it like a ranking change. `count` leaves out what
   * `filters` do, but not what the `filter` strategy drops: never hide a
   * record with that strategy alone when its existence is a secret. Search's
   * default description gains {@link PAGING_NOTE}; an app with its own adds it itself.
   */
  readonly paging?: PagingOptions;
  /**
   * Filters for search, one optional input each (off by default), applied in
   * every core leg. With any declared, an empty `query` and at least one
   * filter lists the records that pass, newest first by `sourceDateOf`
   * (Postgres 16 or later), or by id without it.
   */
  readonly filters?: Readonly<Record<string, SearchFilter>>;
  /**
   * Deep links for anchored passages (spec `chunks.anchors`): each search
   * hit whose passage has an `anchor` gets `passage.link`, built from its
   * entity's citation ({@link mediaFragmentLink}, {@link pageLink},
   * {@link templateLink}, or the app's own). Absent: anchors, no links.
   */
  readonly anchorLink?: AnchorLink;
  /**
   * Deep links from a template each entity carries (a converter that writes
   * one per source): `of` is a trusted SQL expression over the entity row
   * (alias `e`) giving the template text, such as
   * `` sql`e.attrs->>'deep_link'` ``, read with `templateLink`'s tokens
   * (`tokens` renames `{start}` and `{end}`). An entity without one falls
   * back to `anchorLink`, and one without a citation gets no link either way.
   * One read per search that has anchored hits.
   */
  readonly anchorTemplate?: { readonly of: Fragment | Trusted; readonly tokens?: AnchorTokens };
}

/** Pipeline strategies for search: the open steps. Order: rewrite, legs, filter, fuse, rerank. */
export interface SearchStrategies {
  rewrite?(query: string, app: Readonly<Record<string, unknown>>): string;
  /**
   * More ranked lists, by name. A plain list reports `truncated: false`; a
   * `Leg` (`{ items, truncated }`) reports its own cut. `core` carries the
   * call's kind filter and its `filters` (each value, and one predicate over
   * the entity row `e`): a leg that ignores them answers what nobody asked
   * for. With paging on, answer the same list whatever the page: it is cut
   * to the page afterwards.
   */
  extraLegs?(
    query: string,
    app: Readonly<Record<string, unknown>>,
    core: { readonly kinds?: readonly string[]; readonly filters?: AppliedFilters },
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

/** A not-found answer: the registered tool turns it into an `isError` answer (E5). */
const notFound = (d: PackDeps) => env(d, [], [], {}, []);

// --- the plain functions -----------------------------------------------------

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
      await withSourceFacts(d, citations),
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
      sourceAuthor: z.string().nullable().optional(),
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

/**
 * An output schema for an app's own tool that answers the envelope: its own
 * fields (typed as the app likes) plus the envelope's, kept loose so a
 * countdown or a later field never fails validation (0.33.0).
 */
export function envelopeOutputSchema(
  own: Readonly<Record<string, z.ZodType>> = {},
  tier: EnvelopeTier = "full",
) {
  return z.looseObject({ ...own, ...envelopeSchema(tier) });
}

/**
 * The success answer of a tool whose output schema is `envelopeOutputSchema`:
 * the same JSON text block as before (clients reading the text see no change)
 * plus `structuredContent`. Checks the envelope first and throws on a broken
 * one (a tool with an output schema must never answer without it). 0.33.0.
 */
export function envelopeResult(
  answer: object,
  o: { tier?: EnvelopeTier; paging?: boolean } = {},
): { content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown> } {
  const problems = checkEnvelope(answer, { tier: o.tier ?? "full", paging: o.paging ?? false });
  if (problems.length > 0) throw new Error(`envelope broken (${problems.join("; ")})`);
  return {
    content: [{ type: "text", text: JSON.stringify(answer) }],
    structuredContent: answer as Record<string, unknown>,
  };
}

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

/** A tool's core inputs; search's grow with the app's filters and paging. */
function inputsOf(tool: ToolName, d: PackDeps): Record<string, z.ZodType> {
  if (tool !== "search") return INPUTS[tool];
  const filters = Object.entries(d.filters ?? {}).map(([name, f]) => [
    name,
    f.input.optional().describe(f.describe),
  ]);
  const query = z
    .string()
    .max(500)
    .describe("Words or a question. Empty, with a filter set: lists the records that pass it.");
  return {
    ...INPUTS.search,
    ...(d.filters ? { query } : {}),
    ...Object.fromEntries(filters),
    ...(d.paging ? PAGING_INPUTS : {}),
  };
}

/** The core function's input from the call's arguments: what was given, with search's filters together. */
function coreArgsOf(core: object, filters: PackDeps["filters"], args: JsonObject): JsonObject {
  const given = Object.keys(core).filter((k) => args[k] !== undefined);
  const isFilter = (k: string) => filters !== undefined && Object.hasOwn(filters, k);
  const pick = (keys: string[]): JsonObject =>
    Object.fromEntries(keys.map((k) => [k, args[k] ?? null]));
  const named = given.filter(isFilter);
  return {
    ...pick(given.filter((k) => !isFilter(k))),
    ...(named.length > 0 ? { filters: pick(named) } : {}),
  };
}

/** serve's labeled-error shape: content[0] is JSON on every answer. */
const errorAnswer = (error: string) => ({
  content: [{ type: "text", text: JSON.stringify({ error }) }],
  isError: true,
});

/** Search's default description, with a sentence for each option that changes how to read it. */
const searchDescription = (d: PackDeps) =>
  DESCRIPTIONS.search + (d.documents ? DOCUMENTS_NOTE : "") + (d.paging ? PAGING_NOTE : "");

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
   * or null for none; undefined keeps the pack's own (a paged search has one).
   * Never build it from ingested text.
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

/** The values of an extension's own inputs. */
type AppInputs = Parameters<NonNullable<ToolExtension["appFields"]>>[1];

/** A tool's result with the parts the app adds: its `app` fields, then its `guidance`. */
async function withAppParts(
  o: PackOptions,
  tool: ToolName,
  result: ToolResult,
  app: AppInputs,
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
    cb: (args: JsonObject) => Promise<unknown>,
  ): unknown;
};

/** The tool's own result (the app's replacement, or the core function's), or the reason search refused the call. */
async function resultOf(
  o: PackOptions,
  tool: ToolName,
  core: object,
  args: JsonObject,
  app: AppInputs,
) {
  const ext = o.extend?.[tool];
  try {
    if (ext?.replace) return await ext.replace(args);
    const filters = tool === "search" ? o.deps.filters : undefined;
    const input = coreArgsOf(core, filters, args) as never;
    return await CORE[tool](o.deps, input, ext?.strategies, app);
  } catch (error) {
    if (error instanceof SearchRefusedError) return error;
    throw error;
  }
}

/** Fails a bad search option at registration, not on the first search. */
function checkSearchOptions(d: PackDeps): void {
  const { documents, paging, filters, limits } = d;
  tokenNames(d.anchorTemplate?.tokens ?? {});
  if (documents) checkDocumentPolicy(documents, limits.bodyMaxChars);
  if (paging) pagingPolicy(paging, limits.searchMax);
  if (filters) checkFilterNames(filters);
}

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
  checkSearchOptions(o.deps);
  const reg = server as unknown as Registrar;
  const names: string[] = [];
  const descriptions: Record<string, string> = {};
  for (const tool of o.tools) {
    const ext = o.extend?.[tool] ?? {};
    if (ext.strategies && tool !== "search")
      throw new Error(`registerGraphTools: strategies apply to search only, not ${tool}`);
    const core = inputsOf(tool, o.deps);
    const paging = tool === "search" && o.deps.paging !== undefined;
    for (const k of Object.keys(ext.inputs ?? {})) {
      if (Object.hasOwn(core, k))
        throw new Error(`registerGraphTools: ${tool} input "${k}" is a core input`);
    }
    const name = `${o.prefix}_${tool}`;
    const description =
      ext.description ?? (tool === "search" ? searchDescription(o.deps) : DESCRIPTIONS[tool]);
    descriptions[name] = description;
    reg.registerTool(
      name,
      {
        description,
        inputSchema: z.object({ ...core, ...(ext.inputs ?? {}) }),
        outputSchema: z.looseObject({
          ...OUTPUTS[tool],
          ...(paging ? PAGING_OUTPUTS : {}),
          ...envelopeSchema(TIER[tool] ?? "full"),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        const app = Object.fromEntries(Object.keys(ext.inputs ?? {}).map((k) => [k, args[k]]));
        const result = await resultOf(o, tool, core, args, app);
        if (result instanceof SearchRefusedError) return errorAnswer(result.message);
        const subject = SUBJECT[tool];
        if (subject !== undefined && result[subject] === null)
          return errorAnswer(`${String(args.kind)}/${String(args.slug)} not found`);
        const answer = await withAppParts(o, tool, result, app);
        const problems = checkEnvelope(answer, { tier: TIER[tool] ?? "full", paging });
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
