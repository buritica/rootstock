/**
 * `@buritica/rootstock/source/push`: the HOLDER's half of the push door. A
 * holder reads a source only it can reach (a person's machine, a local
 * store) and gives it to an app: it pushes records, then sends its complete
 * listing (the manifest), and the app answers a verdict per record and its
 * reconcile counts. The app's half is `receivePush` and `receiveManifest` in
 * `@buritica/rootstock/source`. This half keeps no state and imports nothing
 * from the platform layer, so a holder whose own state is not Postgres can
 * use it.
 *
 * NEITHER CALL EVER THROWS. A push runs inside a holder's write path or
 * tick, where the app being slow, down or misconfigured must cost the caller
 * a degraded answer, never an exception. Every failure comes back as
 * `{ok: false, kind, reason}`, and `kind` says what the holder may do next:
 *
 *   - `"unknown"`: the request timed out. The app's push is synchronous and
 *     keeps writing after the holder hangs up, so it probably landed;
 *     re-pushing a landed record answers `unchanged`, and the next manifest's
 *     `stale` list names whatever truly did not. A manifest that timed out
 *     may have archived; sending the same complete listing again is
 *     idempotent. Not a failure to page on.
 *   - `"unreachable"`: no answer at all (a refused connection, DNS, a reset).
 *   - `"refused"`: the app answered with an error status (`httpStatus`):
 *     400 a malformed envelope, 413 over a ceiling, 401 a bad token, 503 a
 *     misconfigured app. Retrying the same payload cannot fix a 400 or 413.
 *   - `"invalid"`: a 2xx whose body is not the contract's shape. The app is
 *     another service; a wrong shape is a failure, never read optimistically.
 *   - `"rejected"`: refused locally, before any request (a batch over the
 *     ceilings, `emptied` with entries, a `baseUrl` that does not parse, a
 *     payload that does not serialize). Sending it again cannot help.
 *
 * BATCHING IS THE CALLER'S. A batch over the ceilings is refused locally
 * rather than spending a round trip to be told 413, but it is not split: only
 * the caller knows what to do with a partial result. `batchRecords` splits a
 * list for a caller that wants it split.
 *
 * THE MANIFEST IS ALL OR NOTHING. It is the one message that archives: a
 * holder sends its complete listing or nothing (a failed or partial read
 * sends nothing), and `emptied: true` only, and on every tick, while the
 * source is legitimately empty.
 */

/** One record as the holder sends it. `contentHash` is `contentHashOf` over the fields sent; the app verifies it. */
export interface HolderRecord {
  readonly id: string;
  readonly contentHash: string;
  /** ISO-8601: the record's own last change. */
  readonly updatedAt: string;
  readonly body: string;
  readonly title?: string;
  readonly url?: string | null;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface HolderManifestEntry {
  readonly id: string;
  readonly contentHash: string;
}

/** A verdict the app answered for one record. Unknown words are kept and counted under `other`. */
export interface RecordVerdict {
  readonly id: string;
  readonly status: string;
  readonly reason?: string;
}

export type PushFailureKind = "unknown" | "unreachable" | "refused" | "invalid" | "rejected";

export interface PushFailure {
  readonly ok: false;
  readonly kind: PushFailureKind;
  readonly reason: string;
  /** The app's status, for `refused`. */
  readonly httpStatus?: number;
}

export type RecordsOutcome =
  | {
      readonly ok: true;
      readonly results: readonly RecordVerdict[];
      /** Per status word; words outside the contract count under `other`. */
      readonly counts: Readonly<Record<string, number>>;
    }
  | PushFailure;

export type ManifestOutcome =
  | {
      readonly ok: true;
      /**
       * The app's reconcile counts as it sent them, every non-negative
       * number kept (rootstock's receiver sends `archived`, `parked`,
       * `unparked`; another receiver may name more).
       */
      readonly reconciled: Readonly<Record<string, number>>;
      /** Why the app refused to archive anything this pass (`incomplete`, `empty`, `brake`), when it did. */
      readonly refused?: string;
      /** The ids the app does not hold at the listed hash: push these and nothing else. */
      readonly stale: readonly string[];
      readonly staleTruncated: boolean;
    }
  | PushFailure;

/**
 * The verdict words of the push contract, counted even when zero.
 * rootstock's own receiver (`receivePush`) answers four of them, never
 * `skipped`; `skipped` is for a receiver that declines a record on purpose.
 */
export const PUSH_STATUSES = ["indexed", "unchanged", "skipped", "retry", "error"] as const;

export interface PushClientOptions {
  /** The app's base URL; routes are appended to its path. */
  readonly baseUrl: string;
  /** Sent as a bearer token when present. */
  readonly token?: string;
  /** The HTTP call; pass a wrapper that reads the global lazily if tests swap it. */
  readonly http: (url: string, init: RequestInit) => Promise<Response>;
  /** A signal that aborts after `ms` (the platform's timeout signal). */
  readonly timeoutSignal: (ms: number) => RequestInit["signal"];
  /**
   * The app's ceilings, checked before sending. Default 200 records and 8 MiB
   * of `body` text (UTF-8 bytes). Titles, meta and the JSON envelope are not
   * counted, so an app whose ceiling is on the whole request needs headroom.
   */
  readonly limits?: { readonly maxRecords: number; readonly maxBodyBytes: number };
  /**
   * The bound on a records push for `n` records. A push is no fast request:
   * an app may run model calls per record inside it. Default 45s for one
   * record plus 10s for each further one, capped at five minutes.
   */
  readonly recordsTimeoutMs?: (recordCount: number) => number;
  /** A manifest runs a reconcile and lookups, no model calls. Default 30s. */
  readonly manifestTimeoutMs?: number;
  /** Default `{ records: "/ingest", manifest: "/ingest/manifest" }`. */
  readonly routes?: { readonly records: string; readonly manifest: string };
  /** True for an error that means the request timed out. Default: `name` is `TimeoutError` or `AbortError`. */
  readonly isTimeout?: (err: unknown) => boolean;
}

export interface ManifestOptions {
  /** The source is legitimately empty: only with no entries, on every tick while it stays so. */
  readonly emptied?: boolean;
  /** Fields a surface adds to its manifest (a listing window, say), sent beside the entries. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface PushClient {
  pushRecords(surface: string, records: readonly HolderRecord[]): Promise<RecordsOutcome>;
  pushManifest(
    surface: string,
    entries: readonly HolderManifestEntry[],
    options?: ManifestOptions,
  ): Promise<ManifestOutcome>;
}

export const DEFAULT_PUSH_LIMITS = { maxRecords: 200, maxBodyBytes: 8 * 1024 * 1024 } as const;

/** 45s for one record plus 10s for each further one, capped at five minutes. */
export function defaultRecordsTimeoutMs(recordCount: number): number {
  return Math.min(45_000 + 10_000 * (Math.max(1, recordCount) - 1), 5 * 60_000);
}

const encoder = new TextEncoder();

function bodyBytes(records: readonly HolderRecord[]): number {
  return records.reduce((sum, r) => sum + encoder.encode(r.body).byteLength, 0);
}

/**
 * Split records into batches inside the ceilings, in order. A single record
 * over `maxBodyBytes` on its own is returned in `oversize`, never sent: the
 * app would refuse it whole.
 */
export function batchRecords<T extends HolderRecord>(
  records: readonly T[],
  limits: { readonly maxRecords: number; readonly maxBodyBytes: number } = DEFAULT_PUSH_LIMITS,
): { batches: T[][]; oversize: T[] } {
  const batches: T[][] = [];
  const oversize: T[] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const r of records) {
    const size = encoder.encode(r.body).byteLength;
    if (size > limits.maxBodyBytes) {
      oversize.push(r);
      continue;
    }
    if (
      current.length > 0 &&
      (current.length >= limits.maxRecords || bytes + size > limits.maxBodyBytes)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(r);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return { batches, oversize };
}

function defaultIsTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** An error status as `refused`, carrying the app's `{error}` text when it sent one. */
async function refusedFrom(res: Response): Promise<PushFailure> {
  // The app answers a refused envelope with `{error}` and a real status;
  // carry both out, since the status says whether a retry could work.
  let detail = "";
  try {
    const body = (await res.json()) as { error?: unknown };
    detail = typeof body.error === "string" ? `: ${body.error}` : "";
  } catch {
    // A non-JSON error body (a proxy's page, an empty 502): the status is the useful part.
  }
  return {
    ok: false,
    kind: "refused",
    reason: `HTTP ${res.status}${detail}`,
    httpStatus: res.status,
  };
}

/** The local ceilings, checked before any request; null when the batch fits. */
function overCeilings(
  records: readonly HolderRecord[],
  limits: { readonly maxRecords: number; readonly maxBodyBytes: number },
): PushFailure | null {
  if (records.length > limits.maxRecords) {
    return {
      ok: false,
      kind: "rejected",
      reason: `${records.length} records exceeds the limit of ${limits.maxRecords}; split the batch`,
    };
  }
  const bytes = bodyBytes(records);
  if (bytes > limits.maxBodyBytes) {
    return {
      ok: false,
      kind: "rejected",
      reason: `${bytes} bytes of bodies exceeds the limit of ${limits.maxBodyBytes}; split the batch`,
    };
  }
  return null;
}

function emptyCounts(): Record<string, number> {
  return Object.fromEntries(PUSH_STATUSES.map((s) => [s, 0]));
}

/**
 * The app's per-record verdicts. An entry without a string id and status is
 * dropped and counted nowhere: a caller that must know every record got a
 * verdict compares the ids it sent with `results`.
 */
function readVerdicts(raw: readonly unknown[]): {
  results: RecordVerdict[];
  counts: Record<string, number>;
} {
  const counts = emptyCounts();
  const results: RecordVerdict[] = [];
  for (const r of raw) {
    if (typeof r !== "object" || r === null) continue;
    const { id, status, reason } = r as { id?: unknown; status?: unknown; reason?: unknown };
    if (typeof id !== "string" || typeof status !== "string") continue;
    results.push({ id, status, ...(typeof reason === "string" ? { reason } : {}) });
    const key = (PUSH_STATUSES as readonly string[]).includes(status) ? status : "other";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return { results, counts };
}

/** The app's manifest answer, or `invalid` when it carries no reconcile counts. */
function readManifestAnswer(body: unknown): ManifestOutcome {
  const b = body as { reconciled?: unknown; stale?: unknown; staleTruncated?: unknown } | null;
  const reconciled = b?.reconciled as Record<string, unknown> | undefined;
  if (typeof reconciled !== "object" || reconciled === null) {
    return { ok: false, kind: "invalid", reason: "the app returned no reconcile counts" };
  }
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(reconciled)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) counts[k] = v;
  }
  return {
    ok: true,
    reconciled: counts,
    ...(typeof reconciled.refused === "string" ? { refused: reconciled.refused } : {}),
    stale: Array.isArray(b?.stale)
      ? b.stale.filter((id): id is string => typeof id === "string")
      : [],
    staleTruncated: b?.staleTruncated === true,
  };
}

export function createPushClient(o: PushClientOptions): PushClient {
  const limits = o.limits ?? DEFAULT_PUSH_LIMITS;
  const routes = o.routes ?? { records: "/ingest", manifest: "/ingest/manifest" };
  const recordsTimeoutMs = o.recordsTimeoutMs ?? defaultRecordsTimeoutMs;
  const manifestTimeoutMs = o.manifestTimeoutMs ?? 30_000;
  const isTimeout = o.isTimeout ?? defaultIsTimeout;

  const urlOf = (route: string): string => {
    const url = new URL(o.baseUrl);
    url.pathname = `${url.pathname.replace(/\/$/, "")}${route}`;
    return url.toString();
  };

  const post = async (
    route: string,
    payload: unknown,
    timeoutMs: number,
  ): Promise<{ ok: true; body: unknown } | PushFailure> => {
    // Built before the request: a bad baseUrl or a payload that will not
    // serialize (a BigInt or a cycle in `meta`) is the caller's bug, and must
    // not read as `unreachable`, which a holder retries as an outage.
    let url: string;
    let body: string;
    try {
      url = urlOf(route);
      body = JSON.stringify(payload);
    } catch (err) {
      return { ok: false, kind: "rejected", reason: messageOf(err) };
    }
    let res: Response;
    try {
      res = await o.http(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
        },
        body,
        signal: o.timeoutSignal(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        kind: isTimeout(err) ? "unknown" : "unreachable",
        reason: messageOf(err),
      };
    }
    if (!res.ok) return refusedFrom(res);
    try {
      return { ok: true, body: await res.json() };
    } catch (err) {
      // A body that stops mid-stream on the timeout is the same "it may have landed".
      if (isTimeout(err)) return { ok: false, kind: "unknown", reason: messageOf(err) };
      return { ok: false, kind: "invalid", reason: `invalid JSON response: ${messageOf(err)}` };
    }
  };

  return {
    async pushRecords(surface, records) {
      if (records.length === 0) return { ok: true, results: [], counts: emptyCounts() };
      const over = overCeilings(records, limits);
      if (over) return over;
      const sent = await post(
        routes.records,
        { surface, records },
        recordsTimeoutMs(records.length),
      );
      if (!sent.ok) return sent;
      const raw = (sent.body as { results?: unknown } | null)?.results;
      if (!Array.isArray(raw))
        return { ok: false, kind: "invalid", reason: "the app returned no per-record results" };
      return { ok: true, ...readVerdicts(raw) };
    },

    async pushManifest(surface, entries, options = {}) {
      if (options.emptied && entries.length > 0) {
        // The app refuses this too; refusing here keeps a caller bug from looking like an outage.
        return {
          ok: false,
          kind: "rejected",
          reason: `emptied:true requires an empty listing (got ${entries.length} entries)`,
        };
      }
      const sent = await post(
        routes.manifest,
        { ...options.extra, surface, entries, ...(options.emptied ? { emptied: true } : {}) },
        manifestTimeoutMs,
      );
      return sent.ok ? readManifestAnswer(sent.body) : sent;
    },
  };
}
