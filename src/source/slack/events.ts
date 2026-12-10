/**
 * The Events API body, read into a POINTER: which channel-day or which file
 * changed, never message text. A receiver verifies the request first
 * (`@buritica/rootstock/webhook-verify`'s `verifySlackRequest`), then hands
 * the verified body here; queueing, debouncing and the HTTP answer are the
 * app's. The worker that drains a pointer re-fetches from the Web API, which
 * is also what makes a replayed or out-of-order delivery harmless.
 *
 * EVERYTHING UNRECOGNISED IS IGNORED, with a reason. Slack disables a
 * subscription that keeps failing, so a bot post, a DM, an event type no one
 * acts on and a malformed field must all be answered 200 and dropped; the
 * reason is what a receiver logs.
 *
 * THE DAY IS THE ONE THE DIGEST HOLDING THE MESSAGE IS KEYED BY, which is
 * twice not `event.ts`:
 *   - `message_changed` / `message_deleted` carry `event.ts` = when the EDIT
 *     happened, and the original message's ts one level down.
 *   - A thread reply is composed under its ROOT's day, so `thread_ts` names
 *     the day to recompose, not the reply's own ts.
 * Either mistake lands an edit nowhere until a full sweep reaches the right
 * day.
 *
 * A CANVAS EDIT IS A FILE EVENT. Slack has no canvas event: `file_change`,
 * `file_created` and `file_shared` carry only a file id, so every file event
 * becomes one file pointer and `files.info` tells a canvas from the rest.
 */
import { dayOfTs } from "./ts.ts";

/** A Slack file id. */
export const SLACK_FILE_ID_SHAPE = /^F[A-Z0-9]{1,31}$/;
/** A Slack channel id as a pointer carries it. */
export const SLACK_CHANNEL_ID_SHAPE = /^[A-Z0-9]{1,32}$/;

export type SlackIgnoreReason =
  | "bad_json"
  | "bad_challenge"
  | "not_an_event_callback"
  | "no_event"
  | "bad_file_id"
  | "not_a_message"
  | "bot_message"
  | "not_a_public_channel"
  | "bad_channel"
  | "bad_ts";

export type SlackEventReading =
  /** The `url_verification` handshake: answer 200 with `challenge` as the body. */
  | { readonly kind: "handshake"; readonly challenge: string }
  | {
      readonly kind: "ignored";
      readonly reason: SlackIgnoreReason;
      readonly eventId: string | null;
    }
  /** A file changed, was created or was shared. */
  | {
      readonly kind: "file";
      readonly eventType: "file_change" | "file_created" | "file_shared";
      readonly fileId: string;
      readonly eventId: string | null;
    }
  /** A message in a public channel changed the digest of `day`. */
  | {
      readonly kind: "day";
      readonly channel: string;
      /** UTC `YYYY-MM-DD`. */
      readonly day: string;
      /** The ts the day came from, capped at 32 characters. */
      readonly ts: string;
      /** The message subtype, capped at 64 characters, when there is one. */
      readonly subtype?: string;
      readonly eventId: string | null;
    };

function nestedMessage(
  event: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const inner = event[key];
  return typeof inner === "object" && inner !== null
    ? (inner as Record<string, unknown>)
    : undefined;
}

/** The ts of the message this event is ABOUT, which for an edit or a delete is not the event's own. */
function affectedTs(event: Record<string, unknown>): unknown {
  const nested = (key: string): unknown => {
    const inner = nestedMessage(event, key);
    return inner === undefined ? undefined : (inner.thread_ts ?? inner.ts);
  };
  switch (event.subtype) {
    case "message_changed":
      return nested("message") ?? event.thread_ts ?? event.ts;
    case "message_deleted":
      return nested("previous_message") ?? event.deleted_ts ?? event.thread_ts ?? event.ts;
    default:
      return event.thread_ts ?? event.ts;
  }
}

/**
 * An app's own post. `bot_id` sits at the top level of a plain message but
 * one level down on an edit or a delete, so a status app editing its own
 * message every few minutes would otherwise keep its channel-day queued
 * forever.
 */
function isBotEvent(event: Record<string, unknown>): boolean {
  return [event, nestedMessage(event, "message"), nestedMessage(event, "previous_message")].some(
    (c) => c?.bot_id !== undefined || c?.subtype === "bot_message",
  );
}

/** The body parsed, when it is a JSON object (an array counts, as before); null otherwise. */
function parseObject(body: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
}

/**
 * Read one VERIFIED Events API body. Public channels only (`channel_type`
 * `"channel"`): a DM or a private channel the bot was added to is ignored.
 * `eventId` is capped at 64 characters: it is a stranger's string that
 * reaches a log line.
 */
export function readSlackEvent(body: string): SlackEventReading {
  const envelope = parseObject(body);
  if (envelope === null) return { kind: "ignored", reason: "bad_json", eventId: null };
  const eventId = typeof envelope.event_id === "string" ? envelope.event_id.slice(0, 64) : null;
  const ignored = (reason: SlackIgnoreReason): SlackEventReading => ({
    kind: "ignored",
    reason,
    eventId,
  });

  if (envelope.type === "url_verification") {
    if (typeof envelope.challenge !== "string") return ignored("bad_challenge");
    return { kind: "handshake", challenge: envelope.challenge };
  }
  if (envelope.type !== "event_callback") return ignored("not_an_event_callback");
  const event = envelope.event;
  if (typeof event !== "object" || event === null) return ignored("no_event");
  const e = event as Record<string, unknown>;

  if (e.type === "file_change" || e.type === "file_created" || e.type === "file_shared") {
    const fileId = e.file_id;
    if (typeof fileId !== "string" || !SLACK_FILE_ID_SHAPE.test(fileId))
      return ignored("bad_file_id");
    return { kind: "file", eventType: e.type, fileId, eventId };
  }
  if (e.type !== "message") return ignored("not_a_message");
  if (isBotEvent(e)) return ignored("bot_message");
  if (e.channel_type !== "channel") return ignored("not_a_public_channel");
  const channel = e.channel;
  if (typeof channel !== "string" || !SLACK_CHANNEL_ID_SHAPE.test(channel))
    return ignored("bad_channel");
  const ts = affectedTs(e);
  const day = dayOfTs(ts);
  if (day === null) return ignored("bad_ts");
  return {
    kind: "day",
    channel,
    day,
    ts: String(ts).slice(0, 32),
    ...(typeof e.subtype === "string" ? { subtype: e.subtype.slice(0, 64) } : {}),
    eventId,
  };
}
