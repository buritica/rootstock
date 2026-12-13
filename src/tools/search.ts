/** The pack's search (target §7): the core legs and the app's, filtered, fused and cut to a page. */
import type { Sql } from "../db/index.ts";
import type { GraphLegInput } from "../graph/legs.ts";
import { countMatches, listEntities } from "../graph/matches.ts";
import { fuse, type Hit, type SearchResult, search } from "../graph/read.ts";
import { table } from "../graph/schema.ts";
import { saysIncomplete } from "../retrieval/by-document.ts";
import {
  checkDocumentPolicy,
  type DocumentPolicy,
  type DocumentTextRow,
  documentText,
  type LegSide,
  type LegStrategy,
  pickDocuments,
  runLegs,
  sql,
  trusted,
} from "../retrieval/index.ts";
import { type AnchorLink, linkPassages, perEntityTemplateLink } from "./anchor-link.ts";
import { citationsOf, env } from "./answer.ts";
import type { Envelope, Json } from "./envelope.ts";
import { type AppliedFilters, appliedFilters } from "./filters.ts";
import type { PackDeps, SearchStrategies } from "./index.ts";
import {
  cutPage,
  type PageWindow,
  pageWindow,
  pagingGuidance,
  pagingPolicy,
  type SearchCount,
  type SearchPage,
  SearchRefusedError,
} from "./paging.ts";
import { sourceInstant } from "./source-date.ts";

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
  return async (query, _app, { kinds, filters }) => {
    const ctx: GraphLegInput = {
      db,
      query,
      ...(kinds ? { kinds } : {}),
      ...(filters ? { filter: filters.where } : {}),
    };
    const answer = (await runLegs(ctx, { [name]: leg }, { limit: o.limit }))[name];
    if (!answer) return {};
    const truncated = answer.truncated || saysIncomplete(answer.side);
    return { [name]: { items: answer.items, truncated } };
  };
}

/** Refuses an app leg whose name is a core leg's, or a key `truncated` keeps for something else. */
function checkExtraLegs(names: readonly string[], core: object, d: PackDeps): void {
  for (const k of names) {
    if (Object.hasOwn(core, k) || CORE_LEGS.includes(k))
      throw new Error(`search: extra leg "${k}" would replace a core leg`);
    // Each leg gets a key in `truncated`, where `citations` is the citation cut's.
    if (k === "citations")
      throw new Error('search: extra leg "citations" would collide with truncated.citations');
    // `truncated` has one key per list, and the whole documents take this one.
    if (d.documents && k === "documents")
      throw new Error(`search: extra leg "documents" is taken while PackDeps.documents is set`);
    if (d.paging && k === "fused")
      throw new Error(`search: extra leg "fused" is taken while PackDeps.paging is set`);
  }
}

/** The core lists and the extension's, under names of their own, each with its cut. */
function withExtraLegs(
  d: PackDeps,
  core: SearchResult,
  extra: Awaited<ReturnType<NonNullable<SearchStrategies["extraLegs"]>>>,
) {
  checkExtraLegs(Object.keys(extra), core.legs, d);
  const legs: Record<string, readonly Hit[]> = { ...core.legs };
  const truncated: Record<string, boolean> = { ...core.truncated };
  for (const [k, leg] of Object.entries(extra)) {
    const answer = "items" in leg ? leg : { items: leg, truncated: false };
    legs[k] = answer.items;
    truncated[k] = answer.truncated;
  }
  return { legs, truncated };
}

/** The values of the extension's own inputs, as the strategies take them. */
type AppInputs = Parameters<NonNullable<SearchStrategies["rewrite"]>>[1];

export interface SearchInput {
  readonly query: string;
  readonly kinds?: string[];
  readonly limit?: number;
  /** With `PackDeps.paging` only. */
  readonly offset?: number;
  /** With `PackDeps.paging` only. */
  readonly count?: boolean;
  /** Values by filter name, each as its `PackDeps.filters` input parses it. */
  readonly filters?: Readonly<Record<string, Json | undefined>>;
}

/** What the legs or a listing found, before it is fused into a page. */
interface Found extends Pick<SearchResult, "legs" | "truncated" | "lexicalMode"> {
  readonly coverage: Envelope["coverage"];
  /** A listing without a query: already one list, with no legs to fuse. */
  readonly listed?: readonly Hit[];
}

/** The entities that pass the call's filters, newest first by the app's source date. */
async function listed(d: PackDeps, s: CallSelection, limit: number): Promise<Found> {
  const { items, truncated } = await listEntities(d.sql, d.spec, {
    ...s.core,
    limit,
    ...(d.sourceDateOf ? { orderBy: sql`${sourceInstant(d.sourceDateOf)} DESC NULLS LAST` } : {}),
  });
  return {
    legs: {},
    listed: items,
    truncated: { fused: truncated },
    lexicalMode: {},
    coverage: null,
  };
}

/** The core legs and the app's, each read to `limit`. */
async function ranked(
  d: PackDeps,
  query: string,
  s: CallSelection,
  limit: number,
  strategies: SearchStrategies,
  app: AppInputs,
): Promise<Found> {
  const r = await search(d.sql, d.spec, query, {
    limit,
    embedder: d.embedder,
    ...(d.onEmbedError ? { onEmbedError: d.onEmbedError } : {}),
    ...(d.candidates ? { candidates: d.candidates } : {}),
    ...s.core,
  });
  const extra = strategies.extraLegs ? await strategies.extraLegs(query, app, s.extra) : {};
  return {
    ...withExtraLegs(d, r, extra),
    lexicalMode: r.lexicalMode,
    coverage: r.coverage,
  };
}

/** The call's kinds and filters, as the core legs take them and as `extraLegs` does. */
function selectionOf(input: SearchInput, filters: AppliedFilters | undefined) {
  const kinds = input.kinds ? { kinds: input.kinds } : {};
  return {
    core: { ...kinds, ...(filters ? { filter: filters.where } : {}) },
    extra: { ...kinds, ...(filters ? { filters } : {}) },
  };
}
type CallSelection = ReturnType<typeof selectionOf>;

/** The page the call asks for, or null with paging off. */
function windowOf(d: PackDeps, input: SearchInput, limit: number): PageWindow | null {
  if (d.paging)
    return pageWindow(
      input.offset ?? 0,
      limit,
      pagingPolicy(d.paging, d.limits.searchMax).maxDepth,
    );
  if (input.offset !== undefined || input.count !== undefined)
    throw new Error("search: offset and count need PackDeps.paging");
  return null;
}

/** How many records match, in the strongest form a lexical leg answered in. */
async function countOf(
  d: PackDeps,
  query: string,
  s: CallSelection,
  found: Found,
): Promise<SearchCount> {
  const cap = pagingPolicy(d.paging ?? {}, d.limits.searchMax).countCap;
  if (found.listed)
    return { ...(await countMatches(d.sql, d.spec, { ...s.core, cap })), basis: "filters" };
  const form = Object.values(found.lexicalMode).includes("all") ? "all" : "any";
  const n = await countMatches(d.sql, d.spec, { ...s.core, cap, match: { query, form } });
  return { ...n, basis: `lexical-${form}` };
}

/** Drops what the app's `filter` strategy does, from every list. */
function keepHits(found: Found, keep: (h: Hit) => boolean): Found {
  return {
    ...found,
    legs: Object.fromEntries(Object.entries(found.legs).map(([k, l]) => [k, l.filter(keep)])),
    ...(found.listed ? { listed: found.listed.filter(keep) } : {}),
  };
}

/** The lists as the answer holds them: the call's page with paging on, all of them without. */
function cutTo(window: PageWindow | null, limit: number, found: Found) {
  const { legs, truncated } = found;
  if (!window)
    return { legs, truncated: { ...truncated }, fused: found.listed ?? fuse(legs, limit) };
  const fused = found.listed ?? fuse(legs, window.depth + 1);
  return cutPage(window, { legs, truncated, fused });
}

/** What paging adds to the answer: the page, the count it asked for, and a line saying how to go on. */
function pagingFields(
  d: PackDeps,
  window: PageWindow | null,
  cut: ReturnType<typeof cutTo>,
  shown: number,
  count: SearchCount | undefined,
): { readonly page?: SearchPage; readonly count?: SearchCount; readonly guidance?: string } {
  if (!window || !("page" in cut)) return {};
  const counted = count ? { count } : {};
  const more = cut.truncated.fused === true;
  const filters = d.filters !== undefined;
  return {
    page: cut.page,
    ...counted,
    guidance: pagingGuidance({ page: cut.page, window, shown, more, filters, ...counted }),
  };
}

/** Where ingested text is in a search's answer. */
const UNTRUSTED_FIELDS = [
  "legs.*[].name",
  "legs.*[].slug",
  "legs.*[].passage.text",
  "fused[].name",
  "fused[].slug",
  "fused[].passage.text",
];
/** A passage link is built from a citation's URL, which the source wrote. */
const UNTRUSTED_LINKS = ["legs.*[].passage.link", "fused[].passage.link"];
const UNTRUSTED_DOCUMENTS = ["documents[].name", "documents[].slug", "documents[].text"];

/**
 * The default search. Throws {@link SearchRefusedError} for a call the client
 * can correct (too deep, or neither a query nor a filter). `count` counts
 * what the core legs and filters match: not an extra leg's hits, nor what the
 * `filter` strategy then drops.
 */
export async function searchTool(
  d: PackDeps,
  input: SearchInput,
  strategies: SearchStrategies = {},
  app: AppInputs = {},
) {
  const limit = Math.min(input.limit ?? 10, d.limits.searchMax);
  const window = windowOf(d, input, limit);
  const filters = appliedFilters(d.filters, input.filters);
  const browse = d.filters !== undefined && input.query.trim() === "";
  if (browse && !filters) throw new SearchRefusedError("give a query, or at least one filter");
  // A listing has no query to rewrite, run or rerank by.
  const { filter } = strategies;
  const steps: SearchStrategies = browse ? {} : strategies;
  const query = steps.rewrite ? steps.rewrite(input.query, app) : input.query;
  const selection = selectionOf(input, filters);
  const depth = window?.depth ?? limit;
  const all = browse
    ? await listed(d, selection, depth)
    : await ranked(d, query, selection, depth, strategies, app);
  const found = filter ? keepHits(all, (h) => filter(h, app)) : all;
  const cut = cutTo(window, limit, found);
  const { legs, truncated } = cut;
  // A page's reranking stays on the page, so no record moves to another one.
  const fused = steps.rerank ? (await steps.rerank(query, cut.fused)).slice(0, limit) : cut.fused;
  const count = input.count ? await countOf(d, query, selection, found) : undefined;
  const docs = d.documents ? await documentsFor(d, d.documents, fused) : null;
  // Fused hits are cited first, so a citation cap falls on the legs' tail.
  const ids = [...new Set([...fused, ...Object.values(legs).flat()].map((h) => h.entityId))];
  if (docs) truncated.documents = docs.cut;
  const citations = await citationsOf(d, ids);
  const link = await anchorLinkFor(d, [...fused, ...Object.values(legs).flat()]);
  const linked = link
    ? {
        legs: Object.fromEntries(
          Object.entries(legs).map(([k, l]) => [k, linkPassages(l, citations, link)]),
        ),
        fused: linkPassages(fused, citations, link),
      }
    : { legs, fused };
  return {
    query,
    legs: linked.legs,
    fused: linked.fused,
    lexicalMode: found.lexicalMode,
    ...(docs ? { documents: docs.documents } : {}),
    ...pagingFields(d, window, cut, fused.length, count),
    ...env(
      d,
      citations,
      ids,
      truncated,
      [
        ...UNTRUSTED_FIELDS,
        ...(link ? UNTRUSTED_LINKS : []),
        ...(docs ? UNTRUSTED_DOCUMENTS : []),
        "citations[].nativeId",
        "citations[].url",
      ],
      found.coverage,
    ),
  };
}

/** The link builder for this answer: the pack's, or per-entity templates read for the anchored hits. */
async function anchorLinkFor(d: PackDeps, hits: readonly Hit[]): Promise<AnchorLink | undefined> {
  const t = d.anchorTemplate;
  if (!t) return d.anchorLink;
  const ids = [...new Set(hits.filter((h) => h.passage?.anchor).map((h) => h.entityId))];
  if (ids.length === 0) return d.anchorLink;
  const q = sql`SELECT e.id::text AS id, (${t.of})::text AS template
    FROM ${trusted(table(d.spec, "entities"))} e
   WHERE e.id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb))::uuid)`;
  const rows = await d.sql.unsafe<{ id: string; template: string | null }>(q.text, [...q.params]);
  const templates = new Map(
    rows.flatMap((r) => (r.template ? [[r.id, r.template] as [string, string]] : [])),
  );
  return perEntityTemplateLink(templates, t.tokens, d.anchorLink);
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
