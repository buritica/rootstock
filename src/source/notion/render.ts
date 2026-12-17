/**
 * Blocks and properties to a body and fields. Pure.
 *
 * Headings are the one piece of structure every mode keeps, as Markdown
 * heading lines: a long page is windowed for embedding on its headings, and a
 * labelled section embedded as its own window ranks far above the same text
 * packed with its neighbours. `markup: "markdown"` adds list, to-do, code,
 * quote and divider markup for an app whose downstream reader (an extraction
 * prompt) uses it; `"plain"` renders every other block as its bare text.
 */
import type { NotionBlock, NotionPage } from "./types.ts";

export type NotionMarkup = "plain" | "markdown";

/** `[charOffset, blockId]` per heading in a body: the block id dashless, the form a `#<block>` link takes. */
export type HeadingAnchor = [number, string];

/** The title property's text, found by property type, never by key name. */
export function titleOf(page: NotionPage, untitled = "(untitled)"): string {
  for (const value of Object.values(page.properties)) {
    if (value.type === "title") {
      const text = value.plainText.trim();
      if (text) return text;
    }
  }
  return untitled;
}

/** The first `status` property; else a `select` named Status; else the first `select`. */
export function sourceStatusOf(page: NotionPage): string | null {
  const values = Object.values(page.properties);
  for (const value of values) {
    if (value.type === "status" && value.name) return value.name;
  }
  // A row often carries several selects (Language, Source, Status): the one
  // named Status is the status, not whichever select comes first.
  for (const [key, value] of Object.entries(page.properties)) {
    if (value.type === "select" && value.name && /^status$/i.test(key.trim())) return value.name;
  }
  for (const value of values) {
    if (value.type === "select" && value.name) return value.name;
  }
  return null;
}

/**
 * A Notion AI summary property's text, matched by folded property name
 * (`AI summary`, `ai_summary`, ...) across text properties. Notion writes the
 * literal "No content" into an empty one, which is an absence, not content.
 */
export function aiSummaryOf(page: NotionPage): string | null {
  for (const [key, value] of Object.entries(page.properties)) {
    if (key.toLowerCase().replace(/[^a-z0-9]/g, "") !== "aisummary") continue;
    if (value.type !== "rich_text" && value.type !== "title") continue;
    const text = value.plainText.trim();
    if (!text || text.toLowerCase() === "no content") return null;
    return text;
  }
  return null;
}

/**
 * The first `date` property's start, by type, as Notion serialized it (a
 * date-only `2026-08-12` or a full instant): re-parsing would invent a time
 * of day the source never stated.
 */
export function dateOf(page: NotionPage): string | null {
  for (const value of Object.values(page.properties)) {
    if (value.type === "date" && value.start) return value.start;
  }
  return null;
}

const HEADING_PREFIX: Record<string, string> = {
  heading_1: "# ",
  heading_2: "## ",
  heading_3: "### ",
};

/**
 * List items and to-dos indent two spaces per walk level below the top, so an
 * item inside a toggle indents too: harmless for a prompt, and a reader that
 * needs strict Markdown nesting reads the blocks.
 */
function markdownLine(block: NotionBlock, text: string): string {
  const indent = "  ".repeat(Math.max(0, (block.depth ?? 1) - 1));
  switch (block.type) {
    case "bulleted_list_item":
      return `${indent}- ${text}`;
    case "numbered_list_item":
      return `${indent}1. ${text}`;
    case "to_do":
      return `${indent}- [${block.checked ? "x" : " "}] ${text}`;
    case "quote":
      return text.replace(/^/gm, "> ");
    case "code":
      return `\`\`\`${block.language ?? ""}\n${text}\n\`\`\``;
    default:
      return text;
  }
}

/** `bodyWithAnchors(...).body`. */
export function bodyOf(
  blocks: readonly NotionBlock[],
  opts: { markup?: NotionMarkup } = {},
): string {
  return bodyWithAnchors(blocks, opts).body;
}

/**
 * Block text in block order, blank blocks dropped, joined with a blank line;
 * heading blocks as Markdown heading lines. `anchors` records where each
 * heading landed, so a citation can open at the section a window came from.
 * A synthetic heading (`<id>:heading`, see the client's meeting-notes labels)
 * anchors to the block it labels.
 */
export function bodyWithAnchors(
  blocks: readonly NotionBlock[],
  opts: { markup?: NotionMarkup } = {},
): { body: string; anchors: HeadingAnchor[] } {
  const markdown = opts.markup === "markdown";
  const parts: string[] = [];
  const anchors: HeadingAnchor[] = [];
  let offset = 0;
  for (const block of blocks) {
    const text = block.plainText.trim();
    const divider = markdown && block.type === "divider";
    if (text.length === 0 && !divider) continue;
    if (parts.length > 0) offset += 2;
    // Own keys only: a block type named like a prototype key (`toString`)
    // must not read an inherited function as a heading prefix.
    const prefix = Object.hasOwn(HEADING_PREFIX, block.type)
      ? HEADING_PREFIX[block.type]
      : undefined;
    if (prefix !== undefined)
      anchors.push([offset, block.id.replace(/:heading$/, "").replaceAll("-", "")]);
    const line =
      prefix !== undefined
        ? prefix + text
        : divider
          ? "---"
          : markdown
            ? markdownLine(block, text)
            : text;
    parts.push(line);
    offset += line.length;
  }
  return { body: parts.join("\n\n"), anchors };
}

/**
 * A database row whose content lives in its properties, not its blocks: one
 * `Key: value` line per text-carrying property, never the title (that is the
 * name). `people` holds opaque user ids, so it renders only for ids `names`
 * resolves; an unresolved id is omitted rather than written.
 */
export function propertiesBody(
  page: NotionPage,
  names: ReadonlyMap<string, string> = new Map(),
): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(page.properties)) {
    const text =
      value.type === "rich_text"
        ? value.plainText.trim()
        : value.type === "select" || value.type === "status"
          ? (value.name ?? "")
          : value.type === "url"
            ? (value.value ?? "")
            : value.type === "multi_select"
              ? value.names.join(", ")
              : value.type === "scalar"
                ? value.text
                : value.type === "date"
                  ? [value.start, value.end].filter(Boolean).join(" → ")
                  : value.type === "people"
                    ? value.userIds
                        .map((id) => names.get(id))
                        .filter(Boolean)
                        .join(", ")
                    : "";
    if (text) lines.push(`${key}: ${text}`);
  }
  return lines.join("\n");
}
