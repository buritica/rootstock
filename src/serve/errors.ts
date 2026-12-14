import { q } from "../internal/slice.ts";
import type { LogEvent } from "./types.ts";

const NO_VALUE: unique symbol = Symbol("no value");

/** A refusal at build time: `ERR_ROOTSTOCK_SERVE_CONFIG`, naming the function and the value. */
export function configError(fn: string, detail: string, value: unknown = NO_VALUE): Error {
  const got = value === NO_VALUE ? "" : ` — got ${q(value)}`;
  return Object.assign(new Error(`rootstock serve: ${fn}(): ${detail}${got}`), {
    code: "ERR_ROOTSTOCK_SERVE_CONFIG",
  });
}

export function isPositiveNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

export function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function isPositiveInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

/** A non-negative safe integer. */
export function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Never throws: an error's class for a log line, never its message. */
export function className(err: unknown): string {
  try {
    if (err instanceof Error) return err.name;
    return "non-Error throw";
  } catch {
    return "unreadable error";
  }
}

/** `log`, made safe: a logger that throws never changes what its caller does. */
export function safeLog(log: LogEvent): LogEvent {
  return (event, fields) => {
    try {
      log(event, fields);
    } catch {
      // Dropped: the line is lost, the request is not.
    }
  };
}

/** rootstock's own refusals thrown from inside a handler (the spend ceiling) carry this mark. */
const CLIENT_FACING = Symbol.for("rootstock.clientFacing");
export const clientFacing = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  (err as Record<symbol, unknown>)[CLIENT_FACING] === true;

/** Never throws: an error's message, or null when it cannot be read. */
export function errorMessage(err: unknown): string | null {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    return null;
  }
}
