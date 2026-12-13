/**
 * Deep links to where a passage sits in its source (target §7): a search
 * hit whose passage has an `anchor` gets a `link` built from its entity's
 * citation and that anchor, by the function the app gives as
 * `PackDeps.anchorLink`. Three ready-made ones cover the usual formats.
 */
import type { Anchor } from "../graph/chunkers.ts";
import type { Citation, Hit } from "../graph/read.ts";

/** Builds a passage's link, or null for none. Pure; called once per anchored passage. */
export type AnchorLink = (citation: Citation, anchor: Anchor) => string | null;

const withoutFragment = (url: string) => url.replace(/#.*$/, "");

/**
 * W3C Media Fragments: `<url>#t=<start>,<end>` in seconds, which browsers
 * honour on audio and video. Null for a citation without a URL.
 */
export const mediaFragmentLink: AnchorLink = (c, a) =>
  c.url ? `${withoutFragment(c.url)}#t=${trim(a.start)},${trim(a.end)}` : null;

/** PDF open parameters: `<url>#page=<start>` (anchors in pages, from 1). */
export const pageLink: AnchorLink = (c, a) =>
  c.url ? `${withoutFragment(c.url)}#page=${Math.max(1, Math.floor(a.start))}` : null;

/**
 * A template: `{url}`, `{nativeId}`, `{start}` and `{end}` (whole units,
 * rounded down) are replaced: `{url}` as it is but for any `#fragment`,
 * `{nativeId}` URL-encoded, the numbers as digits. `https://video.example/watch?v={nativeId}&t={start}s`.
 * Null when the template names `{url}` and the citation has none.
 */
export function templateLink(template: string, tokens: AnchorTokens = {}): AnchorLink {
  const [startName, endName] = tokenNames(tokens);
  const names = new Set(["url", "nativeId", startName, endName]);
  return (c, a) => {
    if (template.includes("{url}") && !c.url) return null;
    const values: Record<string, string> = {
      url: withoutFragment(c.url ?? ""),
      nativeId: encodeURIComponent(c.nativeId),
      [startName]: String(Math.floor(a.start)),
      [endName]: String(Math.floor(a.end)),
    };
    // One pass with a function, so nothing inside a source-written URL is read as a pattern.
    return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
      names.has(name) ? (values[name] ?? "") : whole,
    );
  };
}

/**
 * The names a template spells its position tokens with, when not `{start}`
 * and `{end}`: `{ start: "start_s", end: "end_s" }` reads `{start_s}`.
 */
export interface AnchorTokens {
  readonly start?: string;
  readonly end?: string;
}

/** The position tokens' names; refuses one that is not a word or is taken. */
export function tokenNames({ start = "start", end = "end" }: AnchorTokens): [string, string] {
  for (const n of [start, end])
    if (!/^\w+$/.test(n)) throw new Error(`templateLink: bad token name "${n}"`);
  if (new Set(["url", "nativeId", start, end]).size < 4)
    throw new Error(
      `templateLink: token names "${start}" and "${end}" must differ, and from url and nativeId`,
    );
  return [start, end];
}

/**
 * Links from a template each entity carries itself (a source that knows its
 * own deep-link format), read by `PackDeps.anchorTemplate`. `fallback` is
 * used for an entity without one. Like every link it is built per citation.
 */
export function perEntityTemplateLink(
  templates: ReadonlyMap<string, string>,
  tokens: AnchorTokens = {},
  fallback?: AnchorLink,
): AnchorLink {
  const built = new Map<string, AnchorLink>();
  return (c, a) => {
    const t = templates.get(c.entityId);
    if (!t) return fallback ? fallback(c, a) : null;
    let link = built.get(t);
    if (!link) {
      link = templateLink(t, tokens);
      built.set(t, link);
    }
    return link(c, a);
  };
}

/** A number as short decimal text: at most three decimals, no trailing zeros. */
function trim(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

/**
 * Adds `link` to every anchored passage in `hits`, from the first citation
 * of its entity that `link` answers for. Hits without one come back as they were.
 */
export function linkPassages(
  hits: readonly Hit[],
  citations: readonly Citation[],
  link: AnchorLink,
): Hit[] {
  const byEntity = new Map<string, Citation[]>();
  for (const c of citations) {
    const list = byEntity.get(c.entityId) ?? [];
    list.push(c);
    byEntity.set(c.entityId, list);
  }
  return hits.map((h) => {
    const anchor = h.passage?.anchor;
    if (!h.passage || !anchor) return h;
    for (const c of byEntity.get(h.entityId) ?? []) {
      const url = link(c, anchor);
      if (url) return { ...h, passage: { ...h.passage, link: url } };
    }
    return h;
  });
}
