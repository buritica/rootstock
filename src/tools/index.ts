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
  type Citation,
  citationsFor,
  fuse,
  type Hit,
  history,
  RESOLVE_CANDIDATES,
  readEntity,
  resolve,
  search,
  truncateBody,
} from "../graph/read.ts";
import type { GraphSpec } from "../graph/schema.ts";
import { sha256Hex } from "../hash/index.ts";
import {
  type CitationLimits,
  checkEnvelope,
  type Envelope,
  type EnvelopeTier,
  shapeCitations,
  UNTRUSTED_NOTICE,
  untrusted,
} from "./envelope.ts";

export {
  type CheckOptions,
  type CitationLimits,
  checkEnvelope,
  DEFAULT_CITATION_LIMITS,
  type Envelope,
  type EnvelopeTier,
  emptyEnvelope,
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
  read: "Read one entity by kind and slug: its name, description, body and sources.",
  neighborhood: "The entities one or two edges from an entity, and the edges between them.",
  context_pack: "One entity with its body (cut to a limit), its direct neighbors and its sources.",
  resolve:
    "Is this name a known entity? Exact matches only (slug, name, alias); an ambiguous name returns candidates and no match.",
  history: "What changed on an entity, newest first: who, what and when.",
});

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
}

/** Pipeline strategies for search: the open steps. Order: rewrite, legs, filter, fuse, rerank. */
export interface SearchStrategies {
  rewrite?(query: string, app: Readonly<Record<string, unknown>>): string;
  extraLegs?(
    query: string,
    app: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, readonly Hit[]>>>;
  filter?(hit: Hit, app: Readonly<Record<string, unknown>>): boolean;
  rerank?(query: string, fused: readonly Hit[]): Promise<readonly Hit[]>;
}

export interface ToolExtension {
  /** Extra inputs, delivered to strategies and `appFields` as `app`. Core inputs cannot be redefined. */
  readonly inputs?: Readonly<Record<string, z.ZodType>>;
  /** Fills the envelope's `app` area. */
  readonly appFields?: (
    result: Readonly<Record<string, unknown>>,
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

/** A not-found answer: the registered tool turns it into an `isError` answer (E5). */
const notFound = (d: PackDeps) => env(d, [], [], {}, []);

/** The legs `search` itself runs; an extension's extra legs take other names. */
const CORE_LEGS: readonly string[] = ["entities", "passages", "vector"];

// --- the plain functions -----------------------------------------------------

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
    ...(input.kinds ? { kinds: input.kinds } : {}),
  });
  const extra = strategies.extraLegs ? await strategies.extraLegs(query, app) : {};
  for (const k of Object.keys(extra)) {
    if (Object.hasOwn(r.legs, k) || CORE_LEGS.includes(k))
      throw new Error(`search: extra leg "${k}" would replace a core leg`);
    // Each leg gets a key in `truncated`, where `citations` is the citation cut's.
    if (k === "citations")
      throw new Error('search: extra leg "citations" would collide with truncated.citations');
  }
  const legs: Record<string, readonly Hit[]> = { ...r.legs, ...extra };
  if (strategies.filter) {
    const keep = strategies.filter;
    for (const k of Object.keys(legs)) legs[k] = (legs[k] ?? []).filter((h) => keep(h, app));
  }
  let fused: readonly Hit[] = fuse(legs, limit);
  if (strategies.rerank) fused = (await strategies.rerank(query, fused)).slice(0, limit);
  // Fused hits are cited first, so a citation cap falls on the legs' tail.
  const ids = [...new Set([...fused, ...Object.values(legs).flat()].map((h) => h.entityId))];
  const truncated: Record<string, boolean> = { ...r.truncated };
  for (const k of Object.keys(extra)) truncated[k] ??= false;
  return {
    query,
    legs,
    fused,
    lexicalMode: r.lexicalMode,
    ...env(
      d,
      await citationsFor(d.sql, d.spec, ids),
      ids,
      truncated,
      [
        "legs.*[].name",
        "legs.*[].slug",
        "legs.*[].passage.text",
        "fused[].name",
        "fused[].slug",
        "fused[].passage.text",
        "citations[].nativeId",
        "citations[].url",
      ],
      r.coverage,
    ),
  };
}

export async function readTool(d: PackDeps, input: { kind: string; slug: string }) {
  const e = await readEntity(d.sql, d.spec, input);
  if (!e) return { entity: null, ...notFound(d) };
  const { body, cut } = truncateBody(e.body, d.limits.bodyMaxChars);
  return {
    entity: { ...e, body },
    ...env(d, await citationsFor(d.sql, d.spec, [e.id]), [e.id], { body: cut }, [
      "entity.slug",
      "entity.name",
      "entity.description",
      "entity.body",
      "entity.attrs",
    ]),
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
      await citationsFor(
        d.sql,
        d.spec,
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
      citations,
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
    }),
  ),
  coverage: z.record(z.string(), z.union([z.number(), z.boolean(), z.null()])).nullable(),
  truncated: z.record(z.string(), z.boolean()),
  untrusted: z.object({ fields: z.array(z.string()), notice: z.string().min(1) }),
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
  read: ENTITY_KEY,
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
  },
  read: { entity: z.unknown() },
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
  /**
   * Hears an answer that broke the envelope; the handler still returns it.
   * Pass the app's logger in production. Without it the call fails, which is
   * what tests want. The listener does not make every broken answer
   * servable: the MCP SDK then checks the answer against the tool's output
   * schema, which types the envelope, so a wrong-shaped envelope field
   * (citations, coverage, truncated, untrusted, app) is heard here and the
   * call still fails, as the SDK's output validation error. Only problems
   * that schema cannot see are served: a malformed untrusted path, or one
   * whose top-level key the answer lacks.
   */
  readonly onEnvelopeViolation?: (tool: string, problems: readonly string[]) => void;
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
): { names: string[]; descriptionsVersion: string } {
  if (!/^[a-z][a-z0-9]{0,19}$/.test(o.prefix))
    throw new Error(`registerGraphTools: bad prefix "${o.prefix}"`);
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
    const description = ext.description ?? DESCRIPTIONS[tool];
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
        const answer = ext.appFields
          ? { ...result, app: await ext.appFields(result, app) }
          : result;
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
  return { names, descriptionsVersion: descriptionsVersion(descriptions) };
}
