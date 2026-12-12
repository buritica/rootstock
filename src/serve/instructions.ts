// The MCP server's `instructions`: the text a client shows its model before
// any tool call. The SDK returns it from `initialize` (2025-era) and from
// `server/discover` (2026-07-28), so it is resolved for those two only.
import { className, configError, isPositiveInteger } from "./errors.ts";
import type { LogEvent } from "./types.ts";

export interface InstructionOptions {
  /**
   * The server's MCP instructions, returned from `initialize` and
   * `server/discover`. Absent: none. A string is checked when the service is
   * built. A function is called per such request with the caller's headers,
   * after auth, and may answer undefined for none; a result that is too long
   * or not a string, or a throw, sends none and logs
   * `serve.instructions_failed`. The request is served either way.
   */
  instructions?: string | ((caller: { headers: Headers }) => string | undefined);
  /**
   * The most UTF-8 bytes `instructions` may hold. Default 3900: clients cut
   * the text they show the model, and one measured client showed the first
   * 3,900 bytes but not 7,900.
   */
  maxInstructionBytes?: number;
}

const DEFAULT_MAX_INSTRUCTION_BYTES = 3_900;

/** The two requests whose result carries the instructions. */
const CARRIERS: readonly unknown[] = ["initialize", "server/discover"];

const carriesInstructions = (parsed: unknown): boolean =>
  (Array.isArray(parsed) ? parsed : [parsed]).some((m) => CARRIERS.includes(m?.method));

/**
 * Checks the options (throws `ERR_ROOTSTOCK_SERVE_CONFIG`) and returns what a
 * request with this parsed body is sent, if anything. `fields` go on the
 * failure line.
 */
export function instructionsFor(
  o: InstructionOptions,
  log: LogEvent,
): (
  parsed: unknown,
  headers: Headers,
  fields: Readonly<Record<string, unknown>>,
) => string | undefined {
  const { instructions, maxInstructionBytes: maxBytes = DEFAULT_MAX_INSTRUCTION_BYTES } = o;
  if (!isPositiveInteger(maxBytes)) {
    throw configError("createMcpService", "maxInstructionBytes must be an integer > 0", maxBytes);
  }
  if (instructions === undefined) return () => undefined;
  if (typeof instructions === "string") {
    const bytes = Buffer.byteLength(instructions);
    if (bytes > maxBytes) {
      throw configError(
        "createMcpService",
        `instructions is ${bytes} bytes, more than maxInstructionBytes (${maxBytes})`,
      );
    }
    return () => instructions;
  }
  if (typeof instructions !== "function") {
    throw configError(
      "createMcpService",
      "instructions must be a string or a function",
      instructions,
    );
  }
  return (parsed, headers, fields) => {
    if (!carriesInstructions(parsed)) return undefined;
    const failed = (reason: string, detail: Readonly<Record<string, unknown>> = {}) => {
      log("serve.instructions_failed", { ...fields, reason, ...detail });
      return undefined;
    };
    let text: unknown;
    try {
      text = instructions({ headers });
    } catch (err) {
      return failed("threw", { errorClass: className(err), error: err });
    }
    if (text === undefined) return undefined;
    if (typeof text !== "string") return failed("not-a-string");
    const bytes = Buffer.byteLength(text);
    return bytes > maxBytes ? failed("too-large", { bytes, maxBytes }) : text;
  };
}
