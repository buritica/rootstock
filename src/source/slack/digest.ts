/**
 * One channel's messages in, one digest per UTC day out: the shared Slack
 * composer.
 *
 * WHY A DAY, not a channel. A per-channel document is a sliding window: as
 * new messages arrive the oldest slide out. A day document only grows or is
 * corrected, so a channel's whole history stays searchable. It is not frozen
 * once the day ends: a thread lives in its ROOT's day, so a late reply or an
 * edit re-composes that older day. A message rendered under a day other than
 * its own carries its full date, so a reply three weeks late never reads as
 * same-day.
 *
 * LINE GRAMMAR. A message starts a line `[HH:MMZ] Who: text`; the stamp is
 * `[YYYY-MM-DD HH:MMZ]` under a day other than the message's own; Who is a
 * display name, `Name (app)`, `(app)` or `(deleted)`. Replies are prefixed
 * `  ↳ `; a reply whose root was not fetched is prefixed
 * `↳ (reply in earlier thread) ` and files under its own day, so no fetched
 * message is ever silently dropped. Message text is untrusted: its newlines
 * continue on lines indented six spaces (`indentContinuations`), so content
 * cannot forge a column-0 attributed line. That bounds attribution forgery,
 * not persuasion: bodies are quoted source material and a reader must keep
 * treating them as data.
 *
 * WHAT THE CALLER CHOOSES. The separator between threads (`blockSeparator`),
 * whether a long thread is broken into paragraphs for a downstream chunker
 * (`paragraphs`), and what a whitespace-only line inside a message becomes
 * (`blankLines`). An app that embeds whole bodies packs `blocks` into parts
 * itself: every block carries its identity key, its last-change instant and
 * its message count.
 */
import {
  type BlankLines,
  indentContinuations,
  type SlackMessage,
  sanitizeName,
} from "./message.ts";
import { isoOfMs, isParseableTs, tsToMs } from "./ts.ts";

/** One rendered root with its replies (or one orphan reply): the unit an app packs into parts. */
export interface DigestBlock {
  /** The root's ts (an orphan's own). */
  readonly firstTs: string;
  /** The block's identity key: `firstTs` until an app splits the block. */
  readonly key: string;
  /** Epoch seconds of the latest post or edit in the block. */
  readonly maxTs: number;
  readonly text: string;
  /** Messages rendered in the block. */
  readonly count: number;
}

export interface DayDigest {
  /** UTC `YYYY-MM-DD`. */
  readonly day: string;
  /** In ts order. */
  readonly blocks: readonly DigestBlock[];
  /** The blocks joined by `blockSeparator`. */
  readonly text: string;
  readonly messageCount: number;
  /** Epoch seconds of the latest post or edit in the day. */
  readonly lastMessageAt: number;
}

export interface ComposeOptions {
  /** userId → display name. The result is sanitized here whatever it is. */
  readonly names: (userId: string) => string;
  /** Between threads (and orphan replies). Default `"\n\n"`, a paragraph break for a chunker. */
  readonly blockSeparator?: string;
  /**
   * Break a thread into blank-line-separated paragraphs of at most `limit`
   * words (measured by `wordCount`), only between messages. Absent: a thread
   * is one paragraph however long. A single message over the limit stays one
   * paragraph.
   */
  readonly paragraphs?: { readonly limit: number; readonly wordCount: (text: string) => number };
  /** Default `"drop"`. */
  readonly blankLines?: BlankLines;
  /** Prefixes the error for a message with an unusable ts. Default `"slack"`. */
  readonly label?: string;
}

export interface ComposeResult {
  /** In day order. */
  readonly days: readonly DayDigest[];
  /** Messages seen twice (a broadcast reply arrives from history and from replies). */
  readonly duplicates: number;
}

export interface DigestChannel {
  readonly id: string;
  /** Names the channel in the error for an unusable ts. Default: the id. */
  readonly name?: string;
}

function pushInto<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Group one channel's messages (roots and replies, flattened, in any order)
 * into one digest per UTC day. Throws, naming the channel, on a message
 * whose ts is unusable: `toMessage` drops those, so this guards other
 * callers.
 */
export function composeDayDigests(
  channel: DigestChannel,
  messages: readonly SlackMessage[],
  options: ComposeOptions,
): ComposeResult {
  const { names } = options;
  const separator = options.blockSeparator ?? "\n\n";
  const blankLines = options.blankLines ?? "drop";
  const label = options.label ?? "slack";

  /** The ts's instant as an ISO string. */
  const parseTs = (ts: string): string => {
    if (!isParseableTs(ts)) {
      throw new Error(
        `${label}: channel ${JSON.stringify(channel.name ?? channel.id)} has message with unparseable ts ${JSON.stringify(ts)}`,
      );
    }
    return isoOfMs(tsToMs(ts));
  };
  /** The instant a message last CHANGED: its ts, or its edit stamp if later. */
  const lastChangedAt = (message: SlackMessage): number => {
    const base = Number(message.ts);
    if (message.editedTs === undefined) return base;
    parseTs(message.editedTs);
    return Math.max(base, Number(message.editedTs));
  };
  const renderLine = (message: SlackMessage, digestDay: string, prefix: string): string => {
    const iso = parseTs(message.ts);
    const hhmm = iso.slice(11, 16);
    const ownDay = dayOf(iso);
    const stamp = ownDay === digestDay ? `${hhmm}Z` : `${ownDay} ${hhmm}Z`;
    const who = message.deleted
      ? "(deleted)"
      : message.userId !== undefined
        ? sanitizeName(names(message.userId), message.userId)
        : message.botName !== undefined
          ? `${sanitizeName(message.botName, "(app)")} (app)`
          : "(app)";
    // Slack mrkdwn entities → readable text, in this order: entities first
    // (the escaped forms &lt;/&gt; in typed text cannot match them), HTML
    // unescape after (so unescaping cannot fabricate an entity), the newline
    // indent last.
    const text = message.text
      .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${sanitizeName(names(id), id)}`)
      .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
      .replace(/<!(?:here|channel|everyone)>/g, "@channel")
      .replace(/<!subteam\^[A-Z0-9]+\|@?([^>]+)>/g, "@$1")
      .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
      .replace(/<(https?:[^>]+)>/g, "$1")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    return `${prefix}[${stamp}] ${who}: ${indentContinuations(text, blankLines)}`;
  };
  const toText = (lines: readonly string[]): string => {
    const p = options.paragraphs;
    if (p === undefined) return lines.join("\n");
    const paragraphs: string[][] = [];
    let current: string[] = [];
    let words = 0;
    for (const line of lines) {
      const lineWords = p.wordCount(line);
      if (current.length > 0 && words + lineWords > p.limit) {
        paragraphs.push(current);
        current = [];
        words = 0;
      }
      current.push(line);
      words += lineWords;
    }
    if (current.length > 0) paragraphs.push(current);
    return paragraphs.map((lines) => lines.join("\n")).join("\n\n");
  };

  // Dedupe by ts first: a thread_broadcast reply arrives from BOTH
  // conversations.history and conversations.replies.
  const seenTs = new Set<string>();
  let duplicates = 0;
  const roots: SlackMessage[] = [];
  const repliesByRoot = new Map<string, SlackMessage[]>();
  for (const message of messages) {
    if (seenTs.has(message.ts)) {
      duplicates++;
      continue;
    }
    seenTs.add(message.ts);
    if (message.threadTs !== undefined && message.threadTs !== message.ts) {
      pushInto(repliesByRoot, message.threadTs, message);
    } else {
      roots.push(message);
    }
  }
  roots.sort((a, b) => Number(a.ts) - Number(b.ts));
  for (const bucket of repliesByRoot.values()) bucket.sort((a, b) => Number(a.ts) - Number(b.ts));

  const blocksByDay = new Map<string, DigestBlock[]>();
  for (const root of roots) {
    const day = dayOf(parseTs(root.ts));
    const lines = [renderLine(root, day, "")];
    let maxTs = lastChangedAt(root);
    for (const reply of repliesByRoot.get(root.ts) ?? []) {
      lines.push(renderLine(reply, day, "  ↳ "));
      maxTs = Math.max(maxTs, lastChangedAt(reply));
    }
    pushInto(blocksByDay, day, {
      firstTs: root.ts,
      key: root.ts,
      maxTs,
      text: toText(lines),
      count: lines.length,
    });
  }
  const rootTs = new Set(roots.map((r) => r.ts));
  for (const [threadTs, bucket] of repliesByRoot) {
    if (rootTs.has(threadTs)) continue;
    for (const orphan of bucket) {
      const day = dayOf(parseTs(orphan.ts));
      pushInto(blocksByDay, day, {
        firstTs: orphan.ts,
        key: orphan.ts,
        maxTs: lastChangedAt(orphan),
        text: renderLine(orphan, day, "↳ (reply in earlier thread) "),
        count: 1,
      });
    }
  }

  const days = [...blocksByDay.keys()].sort().map((day): DayDigest => {
    const blocks = (blocksByDay.get(day) as DigestBlock[]).sort(
      (a, b) => Number(a.firstTs) - Number(b.firstTs),
    );
    return {
      day,
      blocks,
      text: blocks.map((b) => b.text).join(separator),
      messageCount: blocks.reduce((n, b) => n + b.count, 0),
      lastMessageAt: Math.max(...blocks.map((b) => b.maxTs)),
    };
  });
  return { days, duplicates };
}
