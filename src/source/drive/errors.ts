/**
 * How a failed Drive request reports itself, read from whatever error the
 * transport threw. Two transports throw here: `fetchTransport` (this
 * subpath) and an app's own google-auth-library client (gaxios). Both carry
 * the status on `.status` or `.response.status` (gaxios sometimes as the
 * STRING on `.code`), `Retry-After` on `.response.headers` (a `Headers` or a
 * plain object), and Google's error body on `.response.data.error`. So the
 * readers below accept every one of those shapes: a reader that knows only
 * one silently stops working on a dependency bump.
 */

/** The HTTP status a thrown error carries, or null (a network failure, a timeout). */
export function errorStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } };
  const status = Number(e.status ?? e.response?.status ?? e.code);
  // HTTP's range only: a DOMException carries a legacy numeric `code` (a
  // fetch timeout is 23, an abort 20) and some network failures `code: 0`.
  // Any of those that reached the classifier would read as "a status under
  // 500", the one classification a timeout or a reset must never get.
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

/** `Retry-After` off a thrown error, whichever container it used. */
export function retryAfterHeader(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  const headers = (err as { response?: { headers?: unknown } }).response?.headers;
  if (headers instanceof Headers) return headers.get("retry-after");
  if (typeof headers === "object" && headers !== null) {
    const value = (headers as Record<string, unknown>)["retry-after"];
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return null;
}

/** Retry-After absent or nonsense waits this long… */
const DEFAULT_RETRY_MS = 5_000;
/** …and no single wait exceeds this, however long the API asks for. */
const MAX_RETRY_MS = 60_000;

/** The wait a throttle asks for, in ms. Drive sends `Retry-After` on some throttles and nothing on others. */
export function driveRetryAfterMs(header: string | null | undefined): number {
  // ponytail: an HTTP-date Retry-After reads as NaN and waits the 5s default (production's behaviour); parse dates if drive.rate_limited shows waitMs 5000 with a date header
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_RETRY_MS;
  return Math.min(seconds * 1000, MAX_RETRY_MS);
}

/**
 * True when the error names a rate-limit reason (`rateLimitExceeded`,
 * `userRateLimitExceeded`). Drive spells some throttles as 403, so this is
 * checked before a bare 403 is called a missing grant.
 */
export function isRateLimitReason(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as {
    message?: unknown;
    errors?: unknown;
    response?: { data?: { error?: { errors?: unknown; message?: unknown } } };
  };
  for (const list of [e.errors, e.response?.data?.error?.errors]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const reason =
        typeof item === "object" && item !== null
          ? (item as { reason?: unknown }).reason
          : undefined;
      if (
        typeof reason === "string" &&
        /^(rateLimitExceeded|userRateLimitExceeded)$/.test(reason)
      ) {
        return true;
      }
    }
  }
  const messages = [
    typeof e.message === "string" ? e.message : "",
    typeof e.response?.data?.error?.message === "string" ? e.response.data.error.message : "",
  ];
  return /rateLimitExceeded|userRateLimitExceeded/.test(messages.join(" "));
}

/**
 * True for a 403 that is a refusal (a missing scope or grant), not a
 * throttle: a 403 status without a rate-limit reason, or a message naming
 * insufficient scope or permission when a wrapping error hid the status.
 */
export function isInsufficientScopeError(err: unknown): boolean {
  // ponytail: Drive's exportSizeLimitExceeded is a 403 and reads as a refusal here (fatal, quarantined each run); name it apart if quarantine shows it
  if (typeof err !== "object" || err === null) return false;
  if (errorStatus(err) === 403) return !isRateLimitReason(err);
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && /insufficient.*(scope|permission)/i.test(message);
}

/**
 * True for an Application Default Credentials failure: the run cannot
 * authenticate at all and no retry changes that. Matched on the message
 * because neither shape google-auth-library throws carries a status
 * ("Could not load the default credentials…", "Unable to read the credential
 * file specified by…"). Deliberately narrow: a miss costs some backoff, a
 * loose match would fail a run on a network blip.
 */
export function isCredentialsError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const message = (err as { message?: unknown }).message;
  if (typeof message !== "string") return false;
  return /could not load the default credentials|unable to read the credential file/i.test(message);
}

/**
 * Extraction failures that are permanent properties of one file's bytes: an
 * empty or corrupt PDF, a truncated zip, an archive that unpacks past the
 * ceiling. The same bytes fail the same way every run, so the file may be
 * marked and skipped until it changes. A whitelist on purpose: a timeout, an
 * OOM or a dependency bump that breaks every PDF must stay retried.
 */
const PERMANENT_EXTRACT_FAILURE =
  /malformed or corrupted|corrupted zip|end of central directory|unpacks to .* over the .* ceiling|invalid pdf structure/i;

export function isPermanentExtractFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "InvalidPDFException" || PERMANENT_EXTRACT_FAILURE.test(err.message);
}
