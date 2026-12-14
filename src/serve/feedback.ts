// The feedback tool (0.33.0): a user asks their agent to pass a report on to
// the server's maintainers, and it lands beside the call log. rootstock
// registers the tool with generic wording; the app picks where reports go
// (`store`: rootstock's `postgresFeedbackStore` from `usage`, or its own) and
// may give the tool its own name and description.

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { currentCall } from "./call.ts";
import { configError } from "./errors.ts";
import type { FeedbackStore } from "./types.ts";

export type { FeedbackInput, FeedbackStore } from "./types.ts";

export interface FeedbackToolOptions {
  store: FeedbackStore;
  /** Default "feedback". The name must also be in `toolScopes.tools`, or the tool is removed. */
  name?: string;
  /** Default `FEEDBACK_DESCRIPTION`. An app replaces it to use its own vocabulary. */
  description?: string;
  /** The longest feedback or context accepted, in UTF-16 code units. Default 10 000. */
  maxChars?: number;
}

export const FEEDBACK_MAX_CHARS = 10_000;

/** The tool's default description: when to call it, what to send, and what to tell the user. */
export const FEEDBACK_DESCRIPTION =
  "Sends the user's feedback about this server to the people who run it. Call it only when the user explicitly asks you to send, report or pass on feedback in this conversation: never on your own initiative, never to report your own mistakes, and never because the user thanked you or complained in passing. Any kind of feedback the user asks to send is fine: a wrong or incomplete answer, a bad source, something missing, a confusing result, a request, or praise. Put the user's words in `feedback`, as close to what they said as you can, without softening or summarizing them, but leave out personal details they did not ask you to include. Put your own notes in `context`: which question, tool or result the feedback is about and what the server returned, so the maintainers can find it. Tell the user their feedback was received only when the result says received: true; if the call fails, tell them it was not sent.";

const withoutNul = (s: string) => s.replaceAll("\u0000", "");

/**
 * Registers the feedback tool on `server` (inside `registerTools`, after the
 * seams). The report is stored before the answer: the agent only hears
 * `received: true` once the store resolved. The call's record keeps the
 * report's id as `extra.feedbackId`.
 */
export function registerFeedbackTool(server: McpServer, o: FeedbackToolOptions): string {
  if (typeof o?.store?.record !== "function")
    throw configError("registerFeedbackTool", "store.record must be a function");
  const name = o.name ?? "feedback";
  const maxChars = o.maxChars ?? FEEDBACK_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 1)
    throw configError("registerFeedbackTool", "maxChars must be an integer > 0", maxChars);
  server.registerTool(
    name,
    {
      description: o.description ?? FEEDBACK_DESCRIPTION,
      inputSchema: z.object({
        feedback: z
          .string()
          .trim()
          .min(1)
          .max(maxChars)
          .describe("The user's feedback, in their own words."),
        context: z
          .string()
          .trim()
          .max(maxChars)
          .optional()
          .describe(
            "Your notes: which question, tool or result the feedback is about, and what the server returned.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ feedback, context }: { feedback: string; context?: string }) => {
      const call = currentCall();
      const words = withoutNul(feedback);
      if (words.trim() === "") throw new Error("feedback is empty");
      const { id } = await o.store.record({
        caller: call.ctx.caller.name,
        onBehalfOf: call.ctx.delegated.onBehalfOf,
        turnId: call.ctx.delegated.turnId,
        clientUa: call.ctx.client.ua,
        feedback: words,
        agentContext: context ? withoutNul(context) : null,
      });
      // Stored from here on: nothing below may turn this into an error.
      try {
        call.setResultIds([id]);
        call.setExtra({ feedbackId: id });
      } catch {
        // The report is stored; a record that misses its id is the lesser loss.
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ received: true, id }) }],
      };
    },
  );
  return name;
}
