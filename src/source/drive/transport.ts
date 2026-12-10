/**
 * The one seam between the Drive client and the network: a request in, the
 * parsed body out, any failure thrown. `fetchTransport` is the fetch-native
 * one; an app that already holds a google-auth-library client can pass its
 * `request` instead (both throw errors `errors.ts` can read).
 */

export interface DriveRequest {
  readonly url: string;
  readonly params: Readonly<Record<string, string | number | boolean>>;
  /** How to read a 2xx body. `"json"` is the default and is never sent as a hint. */
  readonly responseType: "json" | "text" | "arraybuffer";
  /** Ceiling on the request: a socket that accepts and never answers would otherwise hang the run. */
  readonly timeoutMs: number;
}

/** One attempt. Never retries itself: the client's envelope owns retrying. */
export type DriveTransport = <T>(req: DriveRequest) => Promise<{ data: T }>;

/** A non-2xx answer, shaped the way the classifier reads every transport's errors. */
export class DriveHttpError extends Error {
  readonly status: number;
  readonly response: { readonly status: number; readonly headers: Headers; readonly data: unknown };
  constructor(status: number, headers: Headers, data: unknown, what: string) {
    const detail =
      typeof data === "object" && data !== null
        ? (data as { error?: { message?: unknown } }).error?.message
        : typeof data === "string"
          ? data.slice(0, 300)
          : undefined;
    super(
      `${what} failed with ${status}${typeof detail === "string" && detail !== "" ? `: ${detail}` : ""}`,
    );
    this.name = "DriveHttpError";
    this.status = status;
    this.response = { status, headers, data };
  }
}

export interface FetchTransportOptions {
  /** The HTTP call; pass a wrapper that reads the global lazily if tests swap it. */
  readonly http: (url: string, init: RequestInit) => Promise<Response>;
  /** A bearer token, asked for on every attempt so a refreshing source stays current. */
  readonly token: () => Promise<string>;
  /** A signal that aborts after `ms` (the platform's timeout signal). */
  readonly timeoutSignal: (ms: number) => RequestInit["signal"];
}

/** `DriveTransport` over fetch. A timeout or a dropped connection throws with no status (transient). */
export function fetchTransport(o: FetchTransportOptions): DriveTransport {
  return async <T>(req: DriveRequest): Promise<{ data: T }> => {
    const url = new URL(req.url);
    for (const [k, v] of Object.entries(req.params)) url.searchParams.set(k, String(v));
    const res = await o.http(url.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${await o.token()}` },
      signal: o.timeoutSignal(req.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let data: unknown = text;
      try {
        data = JSON.parse(text);
      } catch {
        // a non-JSON error body stays text
      }
      throw new DriveHttpError(res.status, res.headers, data, `GET ${url.pathname}`);
    }
    if (req.responseType === "arraybuffer") return { data: (await res.arrayBuffer()) as T };
    if (req.responseType === "text") return { data: (await res.text()) as T };
    return { data: (await res.json()) as T };
  };
}
