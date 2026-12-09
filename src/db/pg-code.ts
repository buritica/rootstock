const CAUSE_DEPTH = 5;
const SQLSTATE_SHAPE = /^[0-9A-Z]{5}$/;

/**
 * First SQLSTATE-shaped `code` or `errno` on err's cause chain (depth 5); never
 * throws. A walk, not `err.code`, because a query builder wraps the driver's
 * error and leaves the SQLSTATE on its cause. `errno` is checked at each hop
 * because `Bun.SQL` puts the SQLSTATE there and sets `code` to
 * `"ERR_POSTGRES_SERVER_ERROR"`. A `code` and an `errno` on one hop: `code` wins.
 * The shape test also matches five-letter system codes such as `EPIPE`, so a
 * socket error can come back as one.
 */
export function pgCode(err: unknown): string | undefined {
  // try/catch because .code/.cause can be throwing accessors on hostile or
  // proxied error objects; inspection must never throw, or the inspector
  // becomes a second failure.
  try {
    let current: unknown = err;
    for (let hop = 0; hop < CAUSE_DEPTH; hop += 1) {
      if (typeof current !== "object" || current === null) return undefined;
      const { code, errno, cause } = current as {
        code?: unknown;
        errno?: unknown;
        cause?: unknown;
      };
      if (typeof code === "string" && SQLSTATE_SHAPE.test(code)) return code;
      if (typeof errno === "string" && SQLSTATE_SHAPE.test(errno)) return errno;
      if (cause === undefined || cause === current) return undefined;
      current = cause;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** SQLSTATEs of a lost connection (§20 A13). */
const CONNECTION_STATE = /^(08...|57P0[1235]|25P03)$/;
/** postgres.js and Bun.SQL codes, and socket errnos, of a lost connection with no SQLSTATE. */
const CONNECTION_CODE =
  /^(CONNECTION_(CLOSED|ENDED|DESTROYED)|CONNECT_TIMEOUT|ERR_POSTGRES_(CONNECTION_CLOSED|CONNECTION_TIMEOUT|IDLE_TIMEOUT|LIFETIME_TIMEOUT)|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|ENOTCONN|EHOSTUNREACH|ENETUNREACH)$/;

/**
 * Whether `err` is a lost connection: a SQLSTATE of class 08, 57P01–03, 57P05 or 25P03 (the session was closed), or
 * a postgres.js, Bun.SQL or socket code on its cause chain. Never throws.
 */
export function connectionLost(err: unknown): boolean {
  // Driver and socket codes first: pgCode reads any 5-character code, EPIPE
  // included, as a SQLSTATE.
  let current: unknown = err;
  for (let hop = 0; hop < 5; hop += 1) {
    if (typeof current !== "object" || current === null) break;
    try {
      const { code, errno, cause } = current as {
        code?: unknown;
        errno?: unknown;
        cause?: unknown;
      };
      if (typeof code === "string" && CONNECTION_CODE.test(code)) return true;
      if (typeof errno === "string" && CONNECTION_CODE.test(errno)) return true;
      if (cause === undefined || cause === current) break;
      current = cause;
    } catch {
      break;
    }
  }
  const state = pgCode(err);
  return state !== undefined && CONNECTION_STATE.test(state);
}
