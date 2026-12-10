/**
 * Slack messages as a digest reads them: the noise filter, the text clean-up
 * and the speaker-name rule. Every field of a raw message is `unknown`
 * because it is Slack's JSON, unvalidated; each is narrowed where it is read.
 *
 * WHAT IS DROPPED (so the composer never sees it): the noise subtypes on
 * `DROP_SUBTYPES`, messages with no usable text, messages with an unusable
 * ts (one poisoned message must not fail its channel), and posts by the apps
 * the caller names in `dropAppIds`. A thread root that is dropped or empty
 * but still owns replies survives as a placeholder, or its replies degrade
 * into mislabeled orphans. NUL bytes are stripped: Postgres text cannot hold
 * them.
 */
import { isParseableTs } from "./ts.ts";

/**
 * Channel-noise subtypes. A DENYLIST on purpose: noise is the closed,
 * enumerable set; content-carrying subtypes (file_share, me_message,
 * bot_message, thread_broadcast, whatever Slack ships next) keep flowing by
 * default.
 */
export const DROP_SUBTYPES: ReadonlySet<string> = new Set([
  "channel_join",
  "channel_leave",
  "channel_rename",
  "channel_topic",
  "channel_purpose",
  "channel_archive",
  "channel_unarchive",
  "channel_canvas_updated",
  "group_join",
  "group_leave",
  "pinned_item",
  "unpinned_item",
  "bot_add",
  "bot_remove",
  "reminder_add",
  "tombstone",
]);

/** The fields of a `conversations.history`/`.replies` message this layer reads. */
export interface RawMessage {
  readonly ts?: unknown;
  readonly user?: unknown;
  readonly username?: unknown;
  readonly text?: unknown;
  readonly thread_ts?: unknown;
  readonly subtype?: unknown;
  readonly app_id?: unknown;
  readonly reply_count?: unknown;
  readonly edited?: { readonly ts?: unknown };
}

/**
 * One message, trimmed to what a digest needs. `ts` doubles as the message
 * id. A reply carries its root's `threadTs`; a root omits it or repeats its
 * own `ts` there. `botName` attributes an app post (no user id, a username).
 */
export interface SlackMessage {
  ts: string;
  userId?: string;
  botName?: string;
  text: string;
  threadTs?: string;
  editedTs?: string;
  /** A tombstoned root kept as a placeholder for its live replies: never attributed. */
  deleted?: boolean;
}

export interface ToMessageOptions {
  /**
   * App ids whose posts are dropped: an app's own answers posted back into a
   * channel it reads would otherwise become sources for its next answer.
   * Matched on the raw `app_id`, which a person cannot set.
   */
  readonly dropAppIds?: ReadonlySet<string>;
}

/** Text without NUL bytes, trimmed. A non-string reads as empty rather than throwing mid-run. */
export function cleanText(raw: unknown): string {
  return typeof raw === "string" ? raw.split("\u0000").join("").trim() : "";
}

/**
 * `null` = filtered out (a noise subtype, no usable text, an unusable ts, or
 * a dropped app's post); the caller counts it. An unusable `thread_ts` or
 * `edited.ts` is treated as absent.
 */
export function toMessage(raw: RawMessage, options: ToMessageOptions = {}): SlackMessage | null {
  if (!isParseableTs(raw.ts)) return null;
  const threadTs = isParseableTs(raw.thread_ts) ? raw.thread_ts : undefined;
  if (typeof raw.app_id === "string" && options.dropAppIds?.has(raw.app_id)) return null;
  const userId = typeof raw.user === "string" ? raw.user : undefined;
  const hasThread = typeof raw.reply_count === "number" && raw.reply_count > 0;
  if (typeof raw.subtype === "string" && DROP_SUBTYPES.has(raw.subtype)) {
    if (!hasThread) return null;
    if (raw.subtype === "tombstone") {
      // No attribution at all: the author's message is gone.
      return { ts: raw.ts, text: "[message deleted]", threadTs, deleted: true };
    }
    // A dropped-but-threaded root (pinned_item, channel_topic, …) was
    // authored by a person: keep the attribution on the placeholder.
    return { ts: raw.ts, userId, text: "[no text content]", threadTs };
  }
  let text = cleanText(raw.text);
  if (text.length === 0) {
    // A thread root with replies but no text (a file upload, a Block
    // Kit-only post) survives as a placeholder too.
    if (!hasThread) return null;
    text = "[no text content]";
  }
  return {
    ts: raw.ts,
    userId,
    botName:
      raw.user === undefined && raw.username !== undefined ? cleanText(raw.username) : undefined,
    text,
    threadTs,
    editedTs: isParseableTs(raw.edited?.ts) ? raw.edited.ts : undefined,
  };
}

/** Display names are one line, capped: they are self-service fields and so untrusted. */
export const MAX_NAME_CHARS = 80;

/** Display names are attacker-controlled: one line, bounded, never empty. */
export function sanitizeName(name: string, fallback: string): string {
  const flat = name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_CHARS);
  return flat.length > 0 ? flat : fallback;
}

/**
 * Blank and whitespace-only lines inside one message: `"drop"` removes them
 * (a chunker that reads a blank line as a paragraph break would otherwise
 * start a passage mid-message); `"keep"` keeps a whitespace-only line as an
 * indented line, as the first version of this layer did.
 */
export type BlankLines = "drop" | "keep";

/**
 * A message's own newlines become continuation lines indented six spaces, so
 * message text, which is untrusted, can never forge a column-0 attributed
 * line. A run of line breaks is one break either way.
 */
export function indentContinuations(text: string, blankLines: BlankLines = "drop"): string {
  if (blankLines === "keep") return text.replace(/[\r\n\u2028\u2029\u0085]+/g, "\n      ");
  return text
    .split(/[\r\n\u2028\u2029\u0085]+/)
    .filter((line) => line.trim() !== "")
    .join("\n      ");
}
