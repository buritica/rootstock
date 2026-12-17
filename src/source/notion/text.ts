/**
 * Notion's JSON to text: rich text runs, block payloads and page properties.
 * Pure. Property types the normalizer does not know are dropped, never
 * coerced: an unmapped value that arrives looking plausible is how a
 * normalizer starts lying.
 */
import type { NotionMention, NotionPropertyValue } from "./types.ts";

/**
 * A plain object: not null, not an array. Notion's JSON is untrusted input,
 * so a value typed as an object may still be neither at runtime.
 */
export function isRecord<T>(value: T): value is T & Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `record[key]` from own properties only, so a key like `toString` never reads an inherited value. */
export function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export interface RichTextItem {
  plain_text?: string;
  /** The run's link target: a URL, or a Notion page URL for a page mention. */
  href?: string | null;
  type?: string;
  mention?: { type?: string; user?: { id?: string } };
}

/**
 * The runs as this module reads them: a value that is not an array is no
 * runs, an entry that is not an object is dropped, a `plain_text` that is
 * not a string reads as "", and an `href` that is not a string as no link.
 * Notion's JSON is untrusted input; one malformed run must not fail a
 * page's read.
 */
function runs(rich: readonly RichTextItem[] | undefined): Run[] {
  if (!Array.isArray(rich)) return [];
  const out: Run[] = [];
  for (const run of rich) {
    if (!isRecord(run)) continue;
    out.push({
      ...run,
      plain_text: typeof run.plain_text === "string" ? run.plain_text : "",
      href: typeof run.href === "string" ? run.href : undefined,
    });
  }
  return out;
}

/** A run after `runs()`: its text is always a string. */
type Run = RichTextItem & { plain_text: string };

/** Whether a run is not one `runs()` reads as is (it would drop or repair it). */
function malformedRun(run: RichTextItem): boolean {
  if (!isRecord(run)) return true;
  return typeof run.plain_text !== "string" || (run.href != null && typeof run.href !== "string");
}

function malformedRuns(rich: readonly RichTextItem[] | undefined): boolean {
  if (rich === undefined) return false;
  return !Array.isArray(rich) || rich.some(malformedRun);
}

/**
 * Whether a block's rich text is malformed: a run list that is not a list,
 * or a run `runs()` would drop or repair. Reading still succeeds; this is
 * what `fetchBlocks` counts as `lossyBlocks`.
 */
export function hasMalformedText(type: string, payload: BlockPayload): boolean {
  if (type === "table_row") {
    const cells = payload.cells;
    return (
      cells !== undefined && (!Array.isArray(cells) || cells.some((cell) => malformedRuns(cell)))
    );
  }
  return malformedRuns(payload.rich_text) || malformedRuns(payload.caption);
}

/** A `table_row`'s cells; anything but an array is no cells. */
function cellsOf(payload: BlockPayload): RichTextItem[][] {
  return Array.isArray(payload.cells) ? payload.cells : [];
}

export function plainText(rich: readonly RichTextItem[] | undefined): string {
  return runs(rich)
    .map((item) => item.plain_text)
    .join("");
}

/**
 * Body text for rich text: `plainText`, except a linked run renders as
 * `[text](url)`, so a heading that links to the document holding the notes
 * keeps the link. Consecutive runs with the same link (one link split by
 * bold or italics) render as one link, and a run whose text is its URL stays
 * bare. Properties keep `plainText`: a title is a name, not prose.
 */
export function linkedText(rich: readonly RichTextItem[] | undefined): string {
  const out: string[] = [];
  const items = runs(rich);
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Run;
    const href = item.href;
    if (!href) {
      out.push(item.plain_text);
      continue;
    }
    let text = item.plain_text;
    while (i + 1 < items.length && items[i + 1]?.href === href) {
      i += 1;
      text += (items[i] as Run).plain_text;
    }
    if (text.trim() === "" || text.trim() === href) out.push(text);
    else out.push(`[${text.replaceAll("]", "\\]")}](${href})`);
  }
  return out.join("");
}

export function mentionsIn(rich: readonly RichTextItem[] | undefined): NotionMention[] {
  const out: NotionMention[] = [];
  for (const item of runs(rich)) {
    const mention = isRecord(item.mention) ? item.mention : undefined;
    const userId = isRecord(mention?.user) ? mention.user.id : undefined;
    if (
      item.type === "mention" &&
      mention?.type === "user" &&
      typeof userId === "string" &&
      userId
    ) {
      out.push({ type: "user", userId });
    }
  }
  return out;
}

/** The block-type payload (the block's own `block.type` property), as far as this module reads it. */
export interface BlockPayload {
  rich_text?: RichTextItem[];
  /** `table_row` only: one rich-text run list per cell. */
  cells?: RichTextItem[][];
  /** `child_page` / `child_database` only: a bare string, not rich text. */
  title?: string;
  /** `to_do` only. */
  checked?: boolean;
  /** `code` only. */
  language?: string;
  /** Media and link blocks. */
  caption?: RichTextItem[];
}

/** Every rich-text run in a block, for mentions: a table row keeps its runs in cells. */
export function blockRichText(type: string, payload: BlockPayload | undefined): RichTextItem[] {
  if (!payload) return [];
  if (type === "table_row") return cellsOf(payload).flatMap((cell) => runs(cell));
  return runs(payload.rich_text);
}

/**
 * A block's own text. Container blocks (callout, quote, toggle) need no case:
 * their summary line is `rich_text` and their children are walked as blocks.
 * A table row joins its cells with " | "; a child page or database
 * contributes its title.
 */
export function blockText(type: string, payload: BlockPayload | undefined): string {
  if (!payload) return "";
  if (type === "table_row") {
    return cellsOf(payload)
      .map((cell) => linkedText(cell))
      .join(" | ");
  }
  if (type === "child_page" || type === "child_database") {
    return typeof payload.title === "string" ? payload.title : "";
  }
  return linkedText(payload.rich_text);
}

/** Block types whose text is their whole content: empty means empty, never omitted. */
const TEXT_BLOCKS: ReadonlySet<string> = new Set([
  "paragraph",
  "heading_1",
  "heading_2",
  "heading_3",
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "toggle",
  "quote",
  "callout",
  "code",
  "table_row",
  "child_page",
  "child_database",
  "template",
]);

/** Block types that carry no text of their own: structure, navigation or a container of other blocks. */
const STRUCTURE_BLOCKS: ReadonlySet<string> = new Set([
  "divider",
  "column_list",
  "column",
  "table",
  "synced_block",
  "transcription",
  "breadcrumb",
  "table_of_contents",
]);

/**
 * True when a block holds content the walk cannot read as text: an image, a
 * file, an embed, an equation, or a type Notion added after this list. A
 * block of an unknown type that still carries rich text is read as text.
 */
export function isUnreadableBlock(type: string, text: string): boolean {
  return !TEXT_BLOCKS.has(type) && !STRUCTURE_BLOCKS.has(type) && text === "";
}

type FormulaOrRollup = {
  type?: string;
  string?: string | null;
  number?: number | null;
  boolean?: boolean | null;
  date?: { start?: string; end?: string | null } | null;
  array?: { type?: string; [k: string]: unknown }[];
};

/**
 * A formula or rollup result as text. A rollup over `show_original` carries
 * its values in `array` (each a property payload): text, numbers and dates
 * render, anything richer is dropped. A false boolean is a value here,
 * unlike an unchecked checkbox.
 */
function formulaText(inner: FormulaOrRollup | null | undefined): string {
  if (!inner) return "";
  if (inner.array)
    return inner.array
      .map((item) => {
        const payload = item as FormulaOrRollup & {
          rich_text?: RichTextItem[];
          title?: RichTextItem[];
          select?: { name?: string } | null;
        };
        return (
          plainText(payload.title ?? payload.rich_text) ||
          (payload.select?.name ?? "") ||
          formulaText(payload)
        );
      })
      .filter(Boolean)
      .join(", ");
  if (inner.date) return [inner.date.start, inner.date.end].filter(Boolean).join(" → ");
  const v = inner.string ?? inner.number ?? inner.boolean;
  return v == null ? "" : String(v);
}

/** A scalar property as text, or null (dropped) when it is empty. */
function scalar(raw: string | number | boolean | null | undefined): NotionPropertyValue | null {
  const text = raw == null || raw === false ? "" : String(raw).trim();
  return text ? { type: "scalar", text } : null;
}

/** One Notion property payload as the closed `NotionPropertyValue` union, or null to drop it. */
export function normalizeProperty(raw: unknown): NotionPropertyValue | null {
  const value = raw as {
    type?: string;
    title?: RichTextItem[];
    rich_text?: RichTextItem[];
    status?: { name?: string } | null;
    select?: { name?: string } | null;
    relation?: { id?: string }[];
    people?: { id?: string }[];
    date?: { start?: string; end?: string | null } | null;
    url?: string | null;
    multi_select?: { name?: string }[];
    number?: number | null;
    checkbox?: boolean;
    email?: string | null;
    phone_number?: string | null;
    created_time?: string;
    last_edited_time?: string;
    unique_id?: { prefix?: string | null; number?: number | null } | null;
    formula?: FormulaOrRollup | null;
    rollup?: FormulaOrRollup | null;
  } | null;
  switch (value?.type) {
    case "title":
      return { type: "title", plainText: plainText(value.title) };
    case "rich_text":
      return { type: "rich_text", plainText: plainText(value.rich_text) };
    case "status":
      return { type: "status", name: value.status?.name ?? null };
    case "select":
      return { type: "select", name: value.select?.name ?? null };
    case "relation":
      return {
        type: "relation",
        pageIds: (value.relation ?? [])
          .map((item) => item.id)
          .filter((id): id is string => typeof id === "string"),
      };
    case "people":
      return {
        type: "people",
        userIds: (value.people ?? [])
          .map((item) => item.id)
          .filter((id): id is string => typeof id === "string"),
      };
    case "date":
      return { type: "date", start: value.date?.start ?? null, end: value.date?.end ?? null };
    case "url":
      return { type: "url", value: value.url ?? null };
    case "multi_select":
      return {
        type: "multi_select",
        names: (value.multi_select ?? [])
          .map((item) => item.name)
          .filter((name): name is string => typeof name === "string"),
      };
    case "number":
    case "email":
    case "phone_number":
    case "created_time":
    case "last_edited_time":
      return scalar(value[value.type]);
    case "checkbox":
      return scalar(value.checkbox ? "yes" : null);
    case "unique_id":
      return scalar(
        value.unique_id?.number == null
          ? null
          : `${value.unique_id.prefix ? `${value.unique_id.prefix}-` : ""}${value.unique_id.number}`,
      );
    case "formula":
    case "rollup":
      return scalar(formulaText(value[value.type]));
    default:
      return null;
  }
}

/** Every property of a raw page, normalized; dropped ones are absent. */
export function normalizeProperties(
  raw: Record<string, unknown> | undefined,
): Record<string, NotionPropertyValue> {
  const properties: Record<string, NotionPropertyValue> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    const normalized = normalizeProperty(value);
    if (normalized) properties[key] = normalized;
  }
  return properties;
}
