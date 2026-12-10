/**
 * Files shared into a channel (PDFs, office documents, emailed messages), as
 * `files.list`/`files.info` describe them. What reads the bytes (office
 * extraction, OCR) is the app's: this layer decides which files are worth
 * reading, where their text comes from, and what a citation points at.
 *
 * ONE CITATION PER FILE: the MESSAGE the file was shared in (`shares`), so a
 * reader lands on the conversation that explains it; the file's own
 * permalink when Slack names no message.
 */

/** One file as a listing reports it. */
export interface SlackFile {
  /** Slack file id, the identity anchor. */
  readonly id: string;
  /** The file's title or name: user-controlled, untrusted. */
  readonly title: string;
  /** Epoch seconds the file was uploaded. */
  readonly createdAt: number;
  /** The permalink of the message the file was attached to, or the file's own. */
  readonly permalink: string;
}

/** Where a file's text comes from. */
export type SlackFileSource =
  /** Download `url` (a `files.slack.com` url_private) and extract by `mimeType`. */
  | { readonly kind: "download"; readonly url: string; readonly mimeType: string }
  /** An email file: its text is on the file object; the download is an HTML preview. */
  | { readonly kind: "email"; readonly text: string };

export interface ReadFileOptions {
  /** The workspace archive base (`archiveBaseUrlOf`). */
  readonly archiveBaseUrl: string;
  /** Mime types the app can extract. Email files are always accepted. */
  readonly accepts: (mimeType: string) => boolean;
  /** Files larger than this are skipped. */
  readonly maxBytes: number;
}

/** One page of `files.list` (page-numbered, not cursor-paginated). */
export interface SlackFilesPage {
  readonly files: readonly Record<string, unknown>[];
  /** Total pages Slack reports; absent means this was the last. */
  readonly pages?: number;
}

/** A `files.list` answer as a page. */
export function filesPageOf(body: Record<string, unknown>): SlackFilesPage {
  const files = Array.isArray(body.files) ? (body.files as Record<string, unknown>[]) : [];
  const pages = (body.paging as { pages?: unknown } | undefined)?.pages;
  return typeof pages === "number" ? { files, pages } : { files };
}

/**
 * Text of a Slack email file, from the file object itself (`subject`,
 * `from`, `headers`, `plain_text`, on both files.list and files.info).
 */
export function slackEmailText(f: Readonly<Record<string, unknown>>): string {
  const addr = (v: unknown) =>
    Array.isArray(v)
      ? v
          .map((a) => (a as { address?: unknown })?.address)
          .filter((a): a is string => typeof a === "string")
          .join(", ")
      : "";
  const headers = (f.headers ?? {}) as Record<string, unknown>;
  const line = (label: string, v: unknown) =>
    typeof v === "string" && v !== "" ? `${label}: ${v}` : "";
  const head = [
    line("Subject", f.subject),
    line("From", addr(f.from)),
    line("To", addr(f.to)),
    line("Reply-To", headers.reply_to),
    line("Date", headers.date),
  ].filter((l) => l !== "");
  const body = typeof f.plain_text === "string" ? f.plain_text.trim() : "";
  return `${head.join("\n")}\n\n${body}`.trim();
}

/**
 * One raw file object → the file and where its text comes from, or null for
 * a file not worth reading: no id or upload time, no `files.slack.com`
 * download url, a type the app cannot extract, a tombstone, over
 * `maxBytes`, or no citation at all.
 */
export function readSlackFile(
  channelId: string,
  f: Readonly<Record<string, unknown>>,
  options: ReadFileOptions,
): { file: SlackFile; source: SlackFileSource } | null {
  // ponytail: null carries no reason; return one when an app has to say why a shared file was not indexed
  const isEmail = f.filetype === "email" || f.mode === "email";
  const mimeType = typeof f.mimetype === "string" ? f.mimetype : "";
  const url = typeof f.url_private_download === "string" ? f.url_private_download : f.url_private;
  if (
    typeof f.id !== "string" ||
    typeof f.created !== "number" ||
    typeof url !== "string" ||
    !url.startsWith("https://files.slack.com/") ||
    !(isEmail || options.accepts(mimeType)) ||
    f.mode === "tombstone" ||
    (typeof f.size === "number" && f.size > options.maxBytes)
  ) {
    return null;
  }
  // shares.public|private -> { <channelId>: [{ ts }] }
  const shares = f.shares as
    | Record<string, Record<string, { ts?: string }[]> | undefined>
    | undefined;
  const ts: unknown = (shares?.public?.[channelId] ?? shares?.private?.[channelId])?.[0]?.ts;
  const permalink =
    typeof ts === "string"
      ? `${options.archiveBaseUrl}/${channelId}/p${ts.replace(".", "")}`
      : f.permalink;
  if (typeof permalink !== "string") return null;
  return {
    file: {
      id: f.id,
      title:
        typeof f.title === "string" && f.title !== ""
          ? f.title
          : typeof f.name === "string"
            ? f.name
            : "",
      createdAt: f.created,
      permalink,
    },
    source: isEmail
      ? { kind: "email", text: slackEmailText(f) }
      : { kind: "download", url, mimeType },
  };
}
