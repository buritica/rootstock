/**
 * `@buritica/rootstock/source/slack`: Slack on the source contract's
 * building blocks. The Web API client (every call a read), the message
 * filter, the channel-day composer, the canvas renderer, the file reader and
 * the Events API reader. Storage, queueing, part packing and the HTTP mount
 * stay with the app.
 */

export { CanvasMarkupError, CanvasUnknownTagError, renderCanvasBody } from "./canvas.ts";
export {
  archiveBaseUrlOf,
  type CallOptions,
  createSlackClient,
  isSlackRateLimited,
  type LogEvent,
  SLACK_API,
  SLACK_BUDGETS,
  SLACK_MAX_PAGES,
  SLACK_RETRY_AFTER,
  SLACK_TIER2_RPS,
  SlackApiError,
  type SlackCanvas,
  type SlackClientOptions,
  type SlackRequest,
  type SlackSpan,
  type SlackWebClient,
  slackRetryAfterMs,
} from "./client.ts";
export {
  type ComposeOptions,
  type ComposeResult,
  composeDayDigests,
  type DayDigest,
  type DigestBlock,
  type DigestChannel,
} from "./digest.ts";
export {
  readSlackEvent,
  SLACK_CHANNEL_ID_SHAPE,
  SLACK_FILE_ID_SHAPE,
  type SlackEventReading,
  type SlackIgnoreReason,
} from "./events.ts";
export {
  filesPageOf,
  type ReadFileOptions,
  readSlackFile,
  type SlackFile,
  type SlackFileSource,
  type SlackFilesPage,
  slackEmailText,
} from "./files.ts";
export {
  type BlankLines,
  cleanText,
  DROP_SUBTYPES,
  indentContinuations,
  MAX_NAME_CHARS,
  type RawMessage,
  type SlackMessage,
  sanitizeName,
  type ToMessageOptions,
  toMessage,
} from "./message.ts";
export { dayOfTs, isoOfMs, isParseableTs, tsToMs } from "./ts.ts";
