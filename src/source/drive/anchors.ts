/**
 * Section links and page ranges for the parts of a long Drive document.
 * A document stored as N parts cites its top unless a part can say where it
 * starts. The Docs API names every heading (`paragraphStyle.headingId`, and
 * the tab it lives in); a link ending in `?tab=<tabId>#heading=<headingId>`
 * opens at it. These functions decide, per part, which heading that is, and
 * which pages or slides a part spans. Pure, no I/O.
 *
 * MATCHING, and why it runs backwards. The export the parts are cut from is
 * plain text, so a heading is found by its text: a whole line equal to it.
 * A table of contents repeats every heading's text as whole lines ABOVE the
 * real headings, so matching forward from the top would land every heading
 * in the table of contents. Matching from the END, each heading at or before
 * where the next one landed, finds the real headings first. A heading whose
 * text is not found is skipped: its part falls back to the previous
 * heading's link, or the document top.
 */

/** The one Drive type with Docs API headings. */
export const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";

/** One heading as the Docs API names it. */
export interface DocHeading {
  tabId: string;
  headingId: string;
  text: string;
}

/** Where `line` starts as a whole line in `text`, at or before `from`, or -1. */
function lastWholeLine(text: string, line: string, from: number): number {
  let at = text.lastIndexOf(line, from);
  while (at >= 0) {
    const startsLine = at === 0 || text[at - 1] === "\n";
    const next = text[at + line.length];
    const endsLine = next === undefined || next === "\n" || next === "\r";
    if (startsLine && endsLine) return at;
    at = at === 0 ? -1 : text.lastIndexOf(line, at - 1);
  }
  return -1;
}

/** Where `probe` first starts a line in `text`, at or after `from`, or -1. */
function firstLineStart(text: string, probe: string, from: number): number {
  let at = text.indexOf(probe, from);
  while (at > 0 && text[at - 1] !== "\n") at = text.indexOf(probe, at + 1);
  return at;
}

/**
 * Where each part starts in `content`, in part order, or -1 for a part that
 * cannot be located. A part's first paragraph is a verbatim slice of the
 * export that starts a line (the splitter only regroups whole paragraphs, or
 * line-cuts of an oversized one), so it locates the part. Line starts only:
 * a short opening ("Jobs") also occurs inside earlier sentences. A part cut
 * mid-line out of a very long line has no line start, and answers -1.
 */
export function partStarts(content: string, parts: readonly string[]): number[] {
  let cursor = 0;
  return parts.map((part) => {
    const probe = part.split("\n\n")[0]?.slice(0, 200) ?? "";
    const start = probe.length === 0 ? -1 : firstLineStart(content, probe, cursor);
    if (start >= 0) cursor = start + 1;
    return start;
  });
}

/**
 * Each part's `[firstPage, lastPage]` (1-based), given where every page
 * starts in `content` (`starts[i]` for page i+1, -1 for a blank page; see
 * `extractOfficeTextWithPages` in `office-extract`), or null where it
 * cannot be said. A part that cannot be located starts where the part
 * before it did, so its range widens rather than guessing. Slides use the
 * same numbers.
 */
export function partPageRanges(
  content: string,
  parts: readonly string[],
  starts: readonly number[],
): ([number, number] | null)[] {
  const pageAt = (offset: number): number | null => {
    let page: number | null = null;
    for (const [i, start] of starts.entries()) {
      if (start < 0) continue;
      if (start > offset) break;
      page = i + 1;
    }
    return page;
  };
  const located = partStarts(content, parts);
  let previous = -1;
  const effective = located.map((start) => {
    if (start >= 0) previous = start;
    return previous;
  });
  return effective.map((start, i) => {
    if (start < 0) return null;
    const next = effective.slice(i + 1).find((s) => s > start);
    const end = (next ?? content.length) - 1;
    const first = pageAt(start);
    const last = pageAt(Math.max(start, end));
    return first === null || last === null ? null : [first, last];
  });
}

/**
 * The link each part should cite, in part order: `fileUrl` for a part
 * before the first located heading, else `fileUrl` anchored at the heading
 * the part starts under.
 */
export function anchoredPartUrls(
  fileUrl: string,
  content: string,
  parts: readonly string[],
  headings: readonly DocHeading[],
): string[] {
  const located: { at: number; heading: DocHeading }[] = [];
  let from = content.length;
  for (let i = headings.length - 1; i >= 0; i--) {
    const heading = headings[i] as DocHeading;
    const text = heading.text.trim();
    if (text.length === 0) continue;
    const at = lastWholeLine(content, text, from);
    if (at < 0) continue;
    located.unshift({ at, heading });
    from = at - 1;
  }

  const base = fileUrl.split("#")[0]?.split("?")[0] ?? fileUrl;
  // A part that cannot be located (one cut mid-line out of a very long
  // line) continues the section of the part before it, since parts are in
  // document order.
  let previous = fileUrl;
  return partStarts(content, parts).map((start) => {
    if (start < 0) return previous;
    let under: DocHeading | undefined;
    for (const { at, heading } of located) {
      if (at > start) break;
      under = heading;
    }
    previous =
      under === undefined
        ? fileUrl
        : `${base}?tab=${encodeURIComponent(under.tabId)}#heading=${encodeURIComponent(under.headingId)}`;
    return previous;
  });
}

/**
 * The headings in a `documents.get` response (`includeTabsContent=true`),
 * in document order across tabs. Only `TITLE`/`HEADING_n` paragraphs: body
 * paragraphs can carry a `headingId` too (a bookmark target), and those are
 * not sections. Nested child tabs are walked in order.
 */
export function headingsOfDocument(doc: { tabs?: DocsTab[] } | null | undefined): DocHeading[] {
  const out: DocHeading[] = [];
  const walk = (tabs: DocsTab[] | undefined): void => {
    if (!Array.isArray(tabs)) return;
    for (const tab of tabs) {
      const tabId = tab?.tabProperties?.tabId;
      for (const element of tab?.documentTab?.body?.content ?? []) {
        const style = element?.paragraph?.paragraphStyle;
        if (
          typeof tabId !== "string" ||
          typeof style?.headingId !== "string" ||
          !/^(TITLE|HEADING_\d)$/.test(style.namedStyleType ?? "")
        )
          continue;
        const text = (element.paragraph?.elements ?? [])
          .map((e) => e?.textRun?.content ?? "")
          .join("")
          .trim();
        if (text.length > 0) out.push({ tabId, headingId: style.headingId, text });
      }
      walk(tab?.childTabs);
    }
  };
  walk(doc?.tabs);
  return out;
}

/** The slice of the Docs API response this module reads; every field optional because it arrives off the network. */
export interface DocsTab {
  tabProperties?: { tabId?: string };
  childTabs?: DocsTab[];
  documentTab?: {
    body?: {
      content?: {
        paragraph?: {
          paragraphStyle?: { namedStyleType?: string; headingId?: string };
          elements?: { textRun?: { content?: string } }[];
        };
      }[];
    };
  };
}

/** The `fields` mask for `documents.get`: headings and their text, nothing else. */
export const DOC_HEADINGS_FIELDS =
  "tabs(tabProperties(tabId),childTabs,documentTab(body(content(paragraph(paragraphStyle(namedStyleType,headingId),elements(textRun(content)))))))";
