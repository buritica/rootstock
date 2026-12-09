// Which MCP protocol era a request speaks, as the serve entries decide it:
// the 2025 streamable transport's rules, and the 2026-07-28 claims that send
// a request to the SDK's modern handler.

import {
  isLegacyRequest,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

export const MCP_PROTOCOL_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/** A body that is empty or that JSON.parse refused. */
export const UNPARSABLE: unique symbol = Symbol("unparsable");

export function parseBody(text: string | undefined): unknown {
  if (text === undefined || text.length === 0) return UNPARSABLE;
  try {
    return JSON.parse(text);
  } catch {
    return UNPARSABLE;
  }
}

/** The streamable transport's Accept rule. */
export function acceptOk(r: Request): boolean {
  const accept = r.headers.get("accept");
  return accept?.includes("application/json") === true && accept.includes("text/event-stream");
}

/** Whether the 2025 transport's Accept rule refuses this request, once the body says it is 2025-era. */
export async function legacyAcceptRefuses(r: Request, parsed: unknown): Promise<boolean> {
  return !acceptOk(r) && (parsed === UNPARSABLE || (await isLegacyRequest(r, parsed)));
}

/**
 * Whether the transport entry hands this request to the SDK's modern leg:
 * the SDK would not serve it as 2025-era, and the client says it speaks a
 * later revision (the per-request envelope claim, or the header). A body the
 * SDK's validation ladder rejects without either (an empty batch, a
 * malformed message) stays with the transport, whose answers are pinned.
 */
export async function isModernRequest(r: Request, parsed: unknown): Promise<boolean> {
  if (parsed === UNPARSABLE || (await isLegacyRequest(r, parsed))) return false;
  if (headerClaimsModern(r)) return true;
  const claims = (m: unknown) => {
    const meta = (m as { params?: { _meta?: unknown } } | null)?.params?._meta;
    return typeof meta === "object" && meta !== null && PROTOCOL_VERSION_META_KEY in meta;
  };
  return Array.isArray(parsed) ? parsed.some(claims) : claims(parsed);
}

/**
 * Whether the MCP-Protocol-Version header names a revision past the 2025
 * era (2026-07-28 on). Only such a request may skip the transport entry's
 * pre-body Accept check: a 2025-era client never sends one, so its answers
 * keep their order and bytes.
 */
export function headerClaimsModern(r: Request): boolean {
  const v = r.headers.get("mcp-protocol-version");
  // Dates compare as strings; LATEST_PROTOCOL_VERSION is the SDK's newest 2025-era one.
  return v !== null && MCP_PROTOCOL_SHAPE.test(v) && v > LATEST_PROTOCOL_VERSION;
}
