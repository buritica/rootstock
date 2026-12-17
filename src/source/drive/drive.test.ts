import { describe, expect, test } from "bun:test";
import { contentHashOf } from "../index.ts";
import {
  assertDriveFolderId,
  createDriveClient,
  type DriveClientOptions,
  type DriveFile,
  type DriveFolderPage,
  DriveHttpError,
  type DriveRequest,
  type DriveStamp,
  type DriveStampStore,
  type DriveTransport,
  driveConnector,
  driveRetryAfterMs,
  errorStatus,
  fetchTransport,
  isDriveFileId,
  isInsufficientScopeError,
  isPermanentExtractFailure,
  isRateLimitReason,
  MAX_FOLDER_DEPTH,
  ModelReadLimitError,
  normalizeDriveUrl,
  retryAfterHeader,
  walkDriveFolders,
} from "./index.ts";

const FOLDER = "application/vnd.google-apps.folder";
const DOC = "application/vnd.google-apps.document";
const PDF = "application/pdf";

type Handler = (req: DriveRequest) => unknown;

/** A client over a scripted transport; a thrown handler error is the transport's failure. */
function harness(handler: Handler, o: Partial<DriveClientOptions> = {}) {
  const requests: DriveRequest[] = [];
  const logs: [string, Record<string, unknown>][] = [];
  const sleeps: number[] = [];
  const transport: DriveTransport = async <T>(req: DriveRequest) => {
    requests.push(req);
    return { data: (await handler(req)) as T };
  };
  const client = createDriveClient({
    transport,
    limiter: { take: async () => {} },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: {
      log: (event, fields) => logs.push([event, fields]),
      logError: (event, err, fields) =>
        logs.push([event, { ...fields, error: err instanceof Error ? err.message : String(err) }]),
    },
    ...o,
  });
  return { client, requests, logs, sleeps };
}

const httpError = (status: number, data: unknown = {}, headers: Record<string, string> = {}) =>
  new DriveHttpError(status, new Headers(headers), data, "GET /x");

const file = (over: Partial<DriveFile> = {}): DriveFile => ({
  id: "f1",
  name: "Doc",
  url: "https://drive.google.com/file/d/f1/view",
  modifiedTime: "2026-01-01T00:00:00.000Z",
  mimeType: DOC,
  ...over,
});

describe("walkDriveFolders", () => {
  const tree: Record<string, DriveFolderPage> = {
    root: { files: [file({ id: "a", name: "a.txt" })], folders: [{ id: "sub", name: "Sub" }] },
    sub: {
      files: [file({ id: "b", name: "b.csv" }), file({ id: "c", name: "c.pdf" })],
      folders: [
        { id: "root", name: "Loop" },
        { id: "venv", name: ".venv" },
        { id: "skip", name: "Skip" },
      ],
    },
    venv: { files: [file({ id: "v" })], folders: [] },
    skip: { files: [file({ id: "s" })], folders: [] },
  };
  const list = async (id: string) => tree[id] as DriveFolderPage;

  test("walks breadth first, sets paths, guards cycles, honours every skip", async () => {
    const seen: string[] = [];
    const files = await walkDriveFolders("root", list, {
      exclude: new Set(["skip"]),
      onSkip: (f) => seen.push(`exclude ${f.path}`),
      skipFolderNames: new Set([".venv"]),
      onSkipByName: (f) => seen.push(`name ${f.path}`),
      skipFileExtensions: new Set(["csv"]),
      onSkipFile: (f) => seen.push(`ext ${f.path}`),
    });
    expect(files.map((f) => [f.id, f.path])).toEqual([
      ["a", "a.txt"],
      ["c", "Sub/c.pdf"],
    ]);
    expect(seen).toEqual(["ext Sub/b.csv", "name Sub/.venv", "exclude Sub/Skip"]);
  });

  test("a root that is also excluded is a contradiction, not an empty walk", async () => {
    await expect(walkDriveFolders("root", list, { exclude: new Set(["root"]) })).rejects.toThrow(
      /also in the exclusion list/,
    );
  });

  test("past the depth cap it throws rather than report a partial listing", async () => {
    let n = 0;
    const deep = async (): Promise<DriveFolderPage> => ({
      files: [],
      folders: [{ id: `d${n++}`, name: "d" }],
    });
    await expect(walkDriveFolders("r", deep)).rejects.toThrow(
      new RegExp(`exceeded ${MAX_FOLDER_DEPTH} levels`),
    );
  });

  test("an id that could change a query expression is refused at every hop", async () => {
    expect(() => assertDriveFolderId("a' or '1'='1", "root")).toThrow(/malformed folder id/);
    await expect(
      walkDriveFolders("root", async () => ({ files: [], folders: [{ id: "x'y", name: "bad" }] })),
    ).rejects.toThrow(/subfolder of root/);
  });

  test("normalizeDriveUrl drops the query string and passes junk through", () => {
    expect(normalizeDriveUrl("https://docs.google.com/d/x/edit?usp=drivesdk")).toBe(
      "https://docs.google.com/d/x/edit",
    );
    expect(normalizeDriveUrl("not a url")).toBe("not a url");
  });
});

describe("error classification", () => {
  test("a 403 with a rate-limit reason is a throttle, a bare 403 a refusal", () => {
    const throttled = httpError(403, { error: { errors: [{ reason: "userRateLimitExceeded" }] } });
    expect(isRateLimitReason(throttled)).toBe(true);
    expect(isInsufficientScopeError(throttled)).toBe(false);
    expect(isInsufficientScopeError(httpError(403))).toBe(true);
    // gaxios's string status on `.code`
    expect(isInsufficientScopeError({ code: "403" })).toBe(true);
    expect(isInsufficientScopeError(new Error("Insufficient Permission: scope"))).toBe(true);
  });

  test("Retry-After is honoured, defaulted and capped", () => {
    expect(driveRetryAfterMs("3")).toBe(3_000);
    expect(driveRetryAfterMs(null)).toBe(5_000);
    expect(driveRetryAfterMs("nonsense")).toBe(5_000);
    expect(driveRetryAfterMs("3600")).toBe(60_000);
  });

  test("only whitelisted extraction failures are permanent", () => {
    expect(isPermanentExtractFailure(new Error("Invalid PDF structure"))).toBe(true);
    const named = new Error("x");
    named.name = "InvalidPDFException";
    expect(isPermanentExtractFailure(named)).toBe(true);
    expect(isPermanentExtractFailure(new Error("timeout"))).toBe(false);
  });
});

describe("the retry envelope", () => {
  test("a 429 waits as asked and does not spend an attempt; a 5xx backs off", async () => {
    let n = 0;
    const h = harness(() => {
      n++;
      if (n === 1) throw httpError(429, {}, { "retry-after": "2" });
      if (n === 2) throw httpError(503);
      return { files: [] };
    });
    await h.client.listFolder("root");
    expect(h.sleeps).toEqual([2_000, 2_000]);
    expect(h.logs.map(([e]) => e)).toEqual(["drive.rate_limited", "drive.transient_error"]);
  });

  test("a refusal fails on the first try, and so does a missing credential", async () => {
    let n = 0;
    const h = harness(() => {
      n++;
      throw httpError(403);
    });
    await expect(h.client.listFolder("root")).rejects.toThrow(/403/);
    expect(n).toBe(1);
    const adc = harness(() => {
      throw new Error("Could not load the default credentials.");
    });
    await expect(adc.client.listFolder("root")).rejects.toThrow(/default credentials/);
    expect(adc.sleeps).toEqual([]);
  });

  test("the hooks see every attempt and may abandon the request", async () => {
    const labels: string[] = [];
    const h = harness(() => ({ files: [] }), {
      hooks: {
        beforeAttempt: (label) => {
          labels.push(label);
          if (labels.length > 1) throw new Error("interrupted");
        },
      },
    });
    await h.client.listFolder("a");
    await expect(h.client.listFolder("b")).rejects.toThrow("interrupted");
    expect(labels).toEqual(["files.list a", "files.list b"]);
  });

  test("a throttle that never lifts halts, and the exhaustion hook can throw its own error", async () => {
    const h = harness(
      () => {
        throw httpError(429);
      },
      {
        budgets: { maxAttempts: 2, maxRateLimitWaits: 1 },
        hooks: {
          onRateLimitExhausted: (label, waits) => {
            throw new Error(`breaker: ${label} after ${waits}`);
          },
        },
      },
    );
    await expect(h.client.listFolder("r")).rejects.toThrow("breaker: files.list r after 2");
  });
});

describe("listing", () => {
  test("pages until the token runs out, folders split from files, shared drives opted in", async () => {
    const h = harness((req) => {
      if (req.params.pageToken === undefined) {
        return {
          files: [
            { id: "d", name: "Dir", mimeType: FOLDER, modifiedTime: "t" },
            {
              id: "f",
              name: "F",
              mimeType: PDF,
              modifiedTime: "t",
              size: "12",
              webViewLink: "https://drive.google.com/file/d/f/view?usp=drivesdk",
              owners: [{ emailAddress: "owner-at-example" }, {}],
            },
          ],
          nextPageToken: "p2",
        };
      }
      return { files: [{ id: "g", name: "G", mimeType: DOC, modifiedTime: "t" }] };
    });
    const page = await h.client.listFolder("root");
    expect(page.folders).toEqual([{ id: "d", name: "Dir" }]);
    expect(page.files[0]).toEqual({
      id: "f",
      name: "F",
      url: "https://drive.google.com/file/d/f/view",
      modifiedTime: "t",
      owners: ["owner-at-example"],
      mimeType: PDF,
      size: 12,
    });
    expect(page.files[1]?.size).toBeUndefined();
    expect(h.requests[0]?.params).toMatchObject({
      q: "'root' in parents and trashed = false",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
  });

  test("a repeated token and a runaway listing both throw", async () => {
    const same = harness(() => ({ files: [], nextPageToken: "same" }));
    await expect(same.client.listFolder("r")).rejects.toThrow(/repeated pagination token/);
    let n = 0;
    const endless = harness(() => ({ files: [], nextPageToken: `t${n++}` }), {
      limits: { maxPages: 3 },
    });
    await expect(endless.client.listFolder("r")).rejects.toThrow(/exceeded 3 pages/);
  });

  test("listFiles walks through the exclusions and reports the ones never met", async () => {
    const h = harness(
      (req) => {
        const q = String(req.params.q);
        if (q.startsWith("'root'"))
          return {
            files: [
              { id: "a", name: "a.csv", mimeType: "text/csv", modifiedTime: "t" },
              { id: "b", name: "b.csv", mimeType: "text/csv", modifiedTime: "t" },
            ],
            folders: [],
          };
        return { files: [] };
      },
      {
        exclude: new Set(["never"]),
        skipFileExtensions: new Set(["csv"]),
      },
    );
    expect(await h.client.listFiles({ folderId: "root", label: "Root" })).toEqual([]);
    expect(h.client.unmatchedExclusions()).toEqual(["never"]);
    expect(h.logs).toContainEqual([
      "drive.files_skipped_by_type",
      { label: "Root", total: 2, byExtension: { csv: 2 } },
    ]);
  });

  test("an exclusion that does not resolve to a folder refuses before anything is read", async () => {
    const h = harness(() => ({ id: "x", mimeType: DOC }), { exclude: new Set(["x"]) });
    await expect(h.client.assertExclusionsResolve()).rejects.toThrow(/is not a folder/);
  });
});

describe("content", () => {
  test("a Google Doc is exported as text, an upload downloaded as media", async () => {
    const h = harness((req) => (req.url.endsWith("/export") ? "exported" : "raw"));
    expect(await h.client.getContent(file())).toBe("exported");
    expect(h.requests[0]?.params).toMatchObject({ mimeType: "text/plain" });
    expect(await h.client.getContent(file({ mimeType: "text/markdown" }))).toBe("raw");
    expect(h.requests[1]?.params).toMatchObject({ alt: "media" });
  });

  test("an unsupported type answers null without a request", async () => {
    const h = harness(() => "x");
    expect(await h.client.getContent(file({ mimeType: "video/mp4" }))).toBeNull();
    expect(h.requests).toEqual([]);
    expect(h.client.scanUnreadable(file())).toBe(false);
  });

  test("over the cap: an export throws, an upload degrades and is marked unreadable", async () => {
    const long = "x".repeat(11);
    const h = harness(() => long, { limits: { maxContentChars: 10 } });
    await expect(h.client.getContent(file())).rejects.toThrow(/over the 10 cap/);
    const upload = file({ mimeType: "text/csv" });
    expect(await h.client.getContent(upload)).toBeNull();
    expect(h.client.scanUnreadable(upload)).toBe(true);
    expect(h.client.scanUnreadable(upload)).toBe(false);
    // Refused before download when the size already proves it.
    const before = h.requests.length;
    expect(await h.client.getContent(file({ mimeType: "text/csv", size: 31 }))).toBeNull();
    expect(h.requests.length).toBe(before);
  });

  test("a non-string body is refused, never coerced", async () => {
    const h = harness(() => ({ not: "text" }));
    await expect(h.client.getContent(file())).rejects.toThrow(/non-string body/);
  });

  test("office files go through the injected extractor and keep their page starts", async () => {
    const h = harness(() => new Uint8Array([1, 2, 3]).buffer, {
      office: {
        isOfficeMime: (m) => m === PDF,
        extract: async (_m, bytes, o) => {
          expect(o.maxUnpackedBytes).toBe(200_000_000);
          return { text: `pdf of ${bytes.byteLength}`, starts: [0, 4] };
        },
      },
    });
    const pdf = file({ mimeType: PDF });
    expect(await h.client.getContent(pdf)).toBe("pdf of 3");
    expect(h.requests[0]?.responseType).toBe("arraybuffer");
    expect(h.client.getPageStarts(pdf)).toEqual({ unit: "pages", starts: [0, 4] });
    expect(h.client.getPageStarts(pdf)).toBeUndefined();
  });

  test("a parse failure answers null; permanent only when the bytes say so", async () => {
    let error = new Error("Invalid PDF structure");
    const h = harness(() => new Uint8Array([1]).buffer, {
      office: {
        isOfficeMime: () => true,
        extract: async () => {
          throw error;
        },
      },
    });
    const pdf = file({ mimeType: PDF });
    expect(await h.client.getContent(pdf)).toBeNull();
    expect(h.client.scanUnreadable(pdf)).toBe(true);
    error = new Error("socket hang up");
    expect(await h.client.getContent(pdf)).toBeNull();
    expect(h.client.scanUnreadable(pdf)).toBe(false);
    expect(await h.client.getContent(file({ mimeType: PDF, size: 60_000_000 }))).toBeNull();
  });

  test("a text-less PDF goes to the model reader, counted; an output overflow is remembered", async () => {
    let answer: () => Promise<string> = async () => "read by model";
    const h = harness(() => new Uint8Array([1]).buffer, {
      office: { isOfficeMime: () => true, extract: async () => ({ text: "  ", starts: [] }) },
      read: () => answer(),
    });
    const pdf = file({ mimeType: PDF });
    expect(await h.client.getContent(pdf)).toBe("read by model");
    answer = async () => {
      throw new ModelReadLimitError("too long");
    };
    expect(await h.client.getContent(pdf)).toBeNull();
    expect(h.client.scanUnreadable(pdf)).toBe(true);
    expect(h.client.takeModelReads()).toEqual({ drive_scans_read: 1, drive_scans_read_failed: 1 });
    expect(h.client.takeModelReads()).toEqual({});
  });

  test("a PDF with no text layer and no reader for it is text-less, not unreadable", async () => {
    let text = "";
    let fail = false;
    const office = {
      isOfficeMime: () => true,
      extract: async () => {
        if (fail) throw new Error("socket hang up");
        return { text, starts: [] };
      },
    };
    const noReader = harness(() => new Uint8Array([1]).buffer, { office });
    const pdf = file({ mimeType: PDF });
    expect(await noReader.client.getContent(pdf)).toBeNull();
    expect(noReader.client.scanUnreadable(pdf)).toBe(false);
    expect(noReader.client.scanTextless(pdf)).toBe(true);
    expect(noReader.client.scanTextless(pdf)).toBe(false);
    // A transient failure after a text-less answer clears the old mark.
    expect(await noReader.client.getContent(pdf)).toBeNull();
    fail = true;
    expect(await noReader.client.getContent(pdf)).toBeNull();
    expect(noReader.client.scanTextless(pdf)).toBe(false);
    fail = false;
    // Whitespace is a body, never a text-less mark.
    text = "  ";
    expect(await noReader.client.getContent(pdf)).toBe("  ");
    expect(noReader.client.scanTextless(pdf)).toBe(false);
    // A reader that the file is too big for leaves it text-less too.
    text = "";
    const overCap = harness(() => new Uint8Array([1, 2]).buffer, {
      office,
      read: async () => "never",
      limits: { maxScanPdfBytes: 1 },
    });
    expect(await overCap.client.getContent(pdf)).toBeNull();
    expect(overCap.client.scanTextless(pdf)).toBe(true);
    // A non-PDF office file with no text is not a scan.
    expect(await noReader.client.getContent(file({ mimeType: "x-docx" }))).toBeNull();
    expect(noReader.client.scanTextless(file({ mimeType: "x-docx" }))).toBe(false);
  });

  test("a listing asks Drive for each file's md5 and keeps it", async () => {
    const h = harness(() => ({
      files: [{ id: "u", name: "u.pdf", mimeType: PDF, modifiedTime: "t", md5Checksum: "abc" }],
    }));
    const page = await h.client.listFolder("root");
    expect(page.files[0]?.md5Checksum).toBe("abc");
    expect(String(h.requests[0]?.params.fields)).toContain("md5Checksum");
  });

  test("an image is described only when the model names a figure kind", async () => {
    let answer = "KIND: chart\nRevenue by quarter";
    const h = harness(() => new Uint8Array([1]).buffer, { read: async () => answer });
    const png = file({ mimeType: "image/png" });
    expect(await h.client.getContent(png)).toBe("Revenue by quarter");
    answer = "KIND: photo\nA dog";
    expect(await h.client.getContent(png)).toBeNull();
    expect(h.client.scanUnreadable(png)).toBe(true);
    expect(await h.client.getContent(file({ mimeType: "image/png", size: 20_000_000 }))).toBeNull();
    expect(h.client.takeModelReads()).toEqual({
      drive_images_described: 1,
      drive_images_skipped: 1,
    });
    // No reader: an image is never downloaded.
    const none = harness(() => new Uint8Array([1]).buffer);
    expect(await none.client.getContent(png)).toBeNull();
    expect(none.requests).toEqual([]);
  });

  test("headings degrade to [] unless the error stops the run", async () => {
    const h = harness(() => ({
      tabs: [
        {
          tabProperties: { tabId: "t.0" },
          documentTab: {
            body: {
              content: [
                {
                  paragraph: {
                    paragraphStyle: { namedStyleType: "HEADING_1", headingId: "h.1" },
                    elements: [{ textRun: { content: "Intro\n" } }],
                  },
                },
              ],
            },
          },
        },
      ],
    }));
    expect(await h.client.getHeadings(file())).toEqual([
      { tabId: "t.0", headingId: "h.1", text: "Intro" },
    ]);
    const failing = harness(() => {
      throw httpError(400);
    });
    expect(await failing.client.getHeadings(file())).toEqual([]);
    const stopping = harness(
      () => {
        throw new Error("stop");
      },
      { budgets: { maxAttempts: 1, maxRateLimitWaits: 0 }, stopsRun: () => true },
    );
    await expect(stopping.client.getHeadings(file())).rejects.toThrow("stop");
  });
});

describe("metadata and the changes feed", () => {
  test("getFile answers null on 404 only", async () => {
    const h = harness(() => {
      throw httpError(404);
    });
    expect(await h.client.getFile("gone")).toBeNull();
    const h2 = harness(() => ({
      id: "f",
      name: "F",
      mimeType: DOC,
      modifiedTime: "t",
      parents: ["p"],
    }));
    expect(await h2.client.getFile("f")).toMatchObject({ id: "f", parents: ["p"] });
    const h3 = harness(() => {
      throw httpError(400);
    });
    await expect(h3.client.getFile("f")).rejects.toThrow(/400/);
  });

  test("getFolder refuses a parent that is not a folder", async () => {
    const h = harness(() => ({ id: "p", name: "P", mimeType: DOC }));
    await expect(h.client.getFolder("p")).rejects.toThrow(/not a folder/);
  });

  test("the feed's start token must be present", async () => {
    expect(await harness(() => ({ startPageToken: "42" })).client.getStartPageToken("d")).toBe(
      "42",
    );
    await expect(harness(() => ({})).client.getStartPageToken("d")).rejects.toThrow(/no token/);
    const page = { changes: [{ fileId: "f", removed: true }], newStartPageToken: "43" };
    expect(await harness(() => page).client.listChanges("d", "42")).toEqual(page);
  });
});

describe("fetchTransport", () => {
  test("sends the token, encodes params, and throws a classifiable error", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const t = fetchTransport({
      http: async (url, init) => {
        seen.push({ url, init });
        if (url.includes("bad"))
          return new Response(
            JSON.stringify({
              error: { message: "nope", errors: [{ reason: "rateLimitExceeded" }] },
            }),
            {
              status: 403,
              headers: { "retry-after": "7" },
            },
          );
        return new Response(JSON.stringify({ ok: true }));
      },
      token: async () => "tok",
      timeoutSignal: () => undefined,
    });
    expect(
      await t({
        url: "https://x.test/files",
        params: { a: true, q: "x y" },
        responseType: "json",
        timeoutMs: 1,
      }),
    ).toEqual({ data: { ok: true } });
    expect(seen[0]?.url).toBe("https://x.test/files?a=true&q=x+y");
    const sent = seen[0]?.init.headers as Record<string, string> | undefined;
    expect(sent?.authorization).toBe("Bearer tok");
    const err = await t({
      url: "https://x.test/bad",
      params: {},
      responseType: "json",
      timeoutMs: 1,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriveHttpError);
    expect(isRateLimitReason(err)).toBe(true);
    expect((err as Error).message).toContain("nope");
  });
});

describe("driveConnector", () => {
  const files: Record<string, DriveFile[]> = {
    a: [
      file({ id: "1", path: "Doc" }),
      file({ id: "2", mimeType: "video/mp4", name: "Clip", owners: [] }),
    ],
    b: [file({ id: "1", path: "Doc" })],
    empty: [],
  };
  const client = {
    listFiles: async (root: { folderId: string }) => files[root.folderId] ?? [],
    getContent: async (f: DriveFile) => (f.mimeType === DOC ? "Intro\nbody" : null),
    getHeadings: async () => [{ tabId: "t.0", headingId: "h.1", text: "Intro" }],
    getPageStarts: () => undefined,
    scanUnreadable: () => false,
  };

  test("lists every root once per file; an empty root makes the listing incomplete", async () => {
    const c = driveConnector({
      client,
      roots: [
        { folderId: "a", label: "A" },
        { folderId: "b", label: "B" },
      ],
    });
    expect(c.capabilities).toEqual({ incremental: false, canBeComplete: true });
    const listing = await c.list(null, "incremental");
    expect(listing.refs.map((r) => r.externalId)).toEqual(["1", "2"]);
    expect(listing.excluded).toBeUndefined();
    expect(listing.complete).toBe(true);
    const withEmpty = driveConnector({
      client,
      roots: [
        { folderId: "a", label: "A" },
        { folderId: "empty", label: "E" },
      ],
    });
    const partial = await withEmpty.list(null, "incremental");
    expect(partial.excluded).toBeUndefined();
    expect(partial.complete).toEqual({ complete: false, reason: "1 of 2 roots listed no files" });
  });

  test("a fetch is the file's text, headings and a content hash over every field", async () => {
    const c = driveConnector({ client, roots: [{ folderId: "a", label: "A" }] });
    const [doc, clip] = (await c.list(null, "incremental")).refs;
    const record = await c.fetch(doc as never);
    expect(record).toMatchObject({
      nativeId: "1",
      title: "Doc",
      body: "Intro\nbody",
      meta: { mimeType: DOC, path: "Doc", content: "text", headings: [{ headingId: "h.1" }] },
    });
    expect(record.contentHash).toBe(contentHashOf(record));
    const bodyless = await c.fetch(clip as never);
    expect(bodyless).toMatchObject({ body: "", meta: { content: "none", owners: [] } });
    await expect(c.fetch({ externalId: "nope", cursor: null })).rejects.toThrow(
      /not in this run's listing/,
    );
  });
});

describe("driveConnector meta", () => {
  test("a PDF carries its page starts and no headings; an unreadable file says so", async () => {
    const pdf = file({ id: "p", mimeType: PDF, name: "Deck" });
    const scan = file({ id: "s", mimeType: PDF, name: "Scan" });
    let headingCalls = 0;
    const c = driveConnector({
      roots: [{ folderId: "r", label: "R" }],
      headings: false,
      client: {
        listFiles: async () => [pdf, scan, file({ id: "d" })],
        getContent: async (f) => (f.id === "s" ? null : "text"),
        getHeadings: async () => {
          headingCalls += 1;
          return [{ tabId: "t", headingId: "h", text: "x" }];
        },
        getPageStarts: (f) => (f.id === "p" ? { unit: "pages", starts: [0] } : undefined),
        scanUnreadable: (f) => f.id === "s",
      },
    });
    const [p, s, d] = (await c.list(null, "incremental")).refs;
    expect((await c.fetch(p as never)).meta).toEqual({
      mimeType: PDF,
      content: "text",
      pageStarts: { unit: "pages", starts: [0] },
    });
    expect((await c.fetch(s as never)).meta).toEqual({ mimeType: PDF, content: "unreadable" });
    expect((await c.fetch(d as never)).meta).toEqual({ mimeType: DOC, content: "text" });
    expect(headingCalls).toBe(0);
  });
});

describe("driveConnector stamps", () => {
  /** A Map as the app's stamp store, counting what the connector asks of it. */
  function memoryStamps() {
    const held = new Map<string, DriveStamp>();
    const reads: string[][] = [];
    const store: DriveStampStore = {
      read: async (ids) => {
        reads.push([...ids]);
        return new Map(ids.flatMap((id) => (held.has(id) ? [[id, held.get(id)]] : [])) as never);
      },
      write: async (id, stamp) => {
        held.set(id, stamp);
      },
    };
    return { store, held, reads };
  }

  const scan = file({ id: "scan", mimeType: PDF, name: "Scan", md5Checksum: "m1" });
  const big = file({ id: "big", mimeType: PDF, name: "Big" });
  const flaky = file({ id: "flaky", mimeType: PDF, name: "Flaky" });
  const plainDoc = file({ id: "plain", name: "No headings" });

  /** A tree whose files the test edits between runs; every content read is counted. */
  function corpus() {
    let files = [file({ id: "doc" }), plainDoc, scan, big, flaky];
    const reads: string[] = [];
    const client = {
      listFiles: async () => files,
      getContent: async (f: DriveFile) => {
        reads.push(f.id);
        return f.mimeType === DOC ? `text of ${f.id} at ${f.modifiedTime}` : null;
      },
      getHeadings: async (f: DriveFile) =>
        f.id === "doc" ? [{ tabId: "t.0", headingId: "h.1", text: "Intro" }] : [],
      getPageStarts: () => undefined,
      scanUnreadable: (f: DriveFile) => f.id === "big",
      scanTextless: (f: DriveFile) => f.id === "scan",
    };
    const edit = (id: string, over: Partial<DriveFile>) => {
      files = files.map((f) => (f.id === id ? { ...f, ...over } : f));
    };
    return { client, reads, edit };
  }

  /** One run as the runner sees it: a ref carrying the stored hash is skipped before fetch. */
  async function run(c: ReturnType<typeof driveConnector>, stored: Map<string, string>) {
    const fetched: string[] = [];
    let unchanged = 0;
    for (const ref of (await c.list(null, "incremental")).refs) {
      if (ref.contentHash !== undefined && stored.get(ref.externalId) === ref.contentHash) {
        unchanged += 1;
        continue;
      }
      const record = await c.fetch(ref);
      fetched.push(record.nativeId);
      if (stored.get(record.nativeId) === record.contentHash) unchanged += 1;
      else stored.set(record.nativeId, record.contentHash);
    }
    return { fetched, unchanged };
  }

  test("off: no ref carries a hash and every file is fetched every run", async () => {
    const { client, reads } = corpus();
    const c = driveConnector({ client, roots: [{ folderId: "r", label: "R" }] });
    const stored = new Map<string, string>();
    await run(c, stored);
    const listing = await c.list(null, "incremental");
    expect(listing.refs.every((r) => !("contentHash" in r))).toBe(true);
    expect(await run(c, stored)).toEqual({
      fetched: ["doc", "plain", "scan", "big", "flaky"],
      unchanged: 5,
    });
    expect(reads).toHaveLength(10);
    // A text-less scan's meta is what it always was, with or without stamps.
    expect((await c.fetch(listing.refs[2] as never)).meta).toEqual({
      mimeType: PDF,
      content: "none",
    });
  });

  test("on: a settled file that lists the same is skipped before fetch", async () => {
    const { client, reads, edit } = corpus();
    const { store, held, reads: storeReads } = memoryStamps();
    const c = driveConnector({ client, roots: [{ folderId: "r", label: "R" }], stamps: store });
    const stored = new Map<string, string>();
    expect(await run(c, stored)).toEqual({
      fetched: ["doc", "plain", "scan", "big", "flaky"],
      unchanged: 0,
    });
    // Text with headings, an unreadable upload and a text-less scan are settled;
    // a Doc with no headings (maybe a failed Docs read) and a plain "none" are not.
    expect([...held.keys()].sort()).toEqual(["big", "doc", "scan"]);
    expect(held.get("doc")?.contentHash).toBe(stored.get("doc"));

    reads.length = 0;
    expect(await run(c, stored)).toEqual({ fetched: ["plain", "flaky"], unchanged: 5 });
    expect(reads).toEqual(["plain", "flaky"]);
    expect(storeReads.at(-1)).toEqual(["doc", "plain", "scan", "big", "flaky"]);

    // An edit, a new upload of the scan, or a rename lists differently: fetched again.
    edit("doc", { modifiedTime: "2026-02-01T00:00:00.000Z" });
    edit("scan", { md5Checksum: "m2" });
    edit("big", { name: "Big (renamed)" });
    reads.length = 0;
    expect(await run(c, stored)).toEqual({
      fetched: ["doc", "plain", "scan", "big", "flaky"],
      unchanged: 3,
    });
    expect(reads).toEqual(["doc", "plain", "scan", "big", "flaky"]);
  });

  test("the stored hash decides: a stamp the database does not hold is fetched", async () => {
    const { client, reads } = corpus();
    const { store } = memoryStamps();
    const c = driveConnector({ client, roots: [{ folderId: "r", label: "R" }], stamps: store });
    await run(c, new Map());
    // A fresh database (or a load that failed after the stamp was written).
    reads.length = 0;
    const second = await run(c, new Map());
    expect(second.fetched).toEqual(["doc", "plain", "scan", "big", "flaky"]);
    expect(reads).toHaveLength(5);
  });

  test("a file whose listing cannot show an edit is never stamped", async () => {
    const { client, edit } = corpus();
    const { store, held } = memoryStamps();
    edit("doc", { modifiedTime: "" });
    edit("big", { modifiedTime: "" });
    edit("scan", { modifiedTime: "" });
    await run(
      driveConnector({ client, roots: [{ folderId: "r", label: "R" }], stamps: store }),
      new Map(),
    );
    // The scan still lists an md5, which changes with its bytes.
    expect([...held.keys()]).toEqual(["scan"]);
  });

  test("the headings option is part of the version", async () => {
    const { client } = corpus();
    const { store } = memoryStamps();
    const roots = [{ folderId: "r", label: "R" }];
    await run(driveConnector({ client, roots, stamps: store }), new Map());
    const off = await driveConnector({ client, roots, stamps: store, headings: false }).list(
      null,
      "incremental",
    );
    expect(off.refs.find((r) => r.externalId === "doc")?.contentHash).toBeUndefined();
  });
});

describe("the edges a happy path never reaches", () => {
  test("Retry-After is read off Headers, a plain object, and a header array", () => {
    expect(retryAfterHeader(httpError(429, {}, { "retry-after": "4" }))).toBe("4");
    expect(retryAfterHeader({ response: { headers: { "retry-after": "5" } } })).toBe("5");
    expect(retryAfterHeader({ response: { headers: { "retry-after": ["6", "9"] } } })).toBe("6");
    expect(retryAfterHeader({ response: { headers: { "retry-after": 7 } } })).toBeNull();
    expect(retryAfterHeader({ response: {} })).toBeNull();
    expect(retryAfterHeader("boom")).toBeNull();
  });

  test("a rate-limit reason on the error's own list counts; junk entries are skipped", () => {
    expect(isRateLimitReason({ errors: [null, "x", { reason: "rateLimitExceeded" }] })).toBe(true);
    expect(isRateLimitReason({ errors: [{ reason: "notFound" }] })).toBe(false);
    expect(isRateLimitReason(null)).toBe(false);
  });

  test("a fetch timeout or abort has no status, so it is transient, not a refusal", async () => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    const abort = new DOMException("aborted", "AbortError");
    expect(errorStatus(timeout)).toBeNull();
    expect(errorStatus(abort)).toBeNull();
    expect(errorStatus({ code: 0 })).toBeNull();
    expect(errorStatus({ code: "403" })).toBe(403);
    let calls = 0;
    const h = harness(() => {
      calls += 1;
      if (calls === 1) throw timeout;
      return "body";
    });
    expect(await h.client.getContent(file())).toBe("body");
    expect(h.logs.map(([event]) => event)).toContain("drive.transient_error");
  });

  test("listFolder refuses an id that could change its query", async () => {
    const h = harness(() => ({ files: [] }));
    await expect(h.client.listFolder("a' or '1'='1")).rejects.toThrow(/malformed folder id/);
    expect(h.requests).toEqual([]);
  });

  test("isDriveFileId accepts url-safe base64 only", () => {
    expect(isDriveFileId("1AbC_d-9")).toBe(true);
    expect(isDriveFileId("a'b")).toBe(false);
    expect(isDriveFileId("")).toBe(false);
  });

  test("a media download that is not binary is refused, never guessed at", async () => {
    const h = harness(() => "not bytes", {
      office: { isOfficeMime: () => true, extract: async () => ({ text: "t", starts: [] }) },
    });
    await expect(h.client.getContent(file({ mimeType: PDF }))).rejects.toThrow(/non-buffer body/);
  });

  test("an office file whose text runs over the cap is logged, marked and bodyless", async () => {
    const h = harness(() => new Uint8Array([1]).buffer, {
      limits: { maxContentChars: 3 },
      office: { isOfficeMime: () => true, extract: async () => ({ text: "four", starts: [] }) },
    });
    const pdf = file({ mimeType: PDF });
    expect(await h.client.getContent(pdf)).toBeNull();
    expect(h.client.scanUnreadable(pdf)).toBe(true);
    expect(h.logs.map(([event]) => event)).toContain("drive.content_too_long");
  });

  test("a failed image read is counted; only an output overflow is remembered", async () => {
    let fail: Error = new Error("503 from the model");
    const h = harness(() => new Uint8Array([1]).buffer, {
      read: async () => {
        throw fail;
      },
    });
    const png = file({ mimeType: "image/png" });
    expect(await h.client.getContent(png)).toBeNull();
    expect(h.client.scanUnreadable(png)).toBe(false);
    fail = new ModelReadLimitError("too long");
    expect(await h.client.getContent(png)).toBeNull();
    expect(h.client.scanUnreadable(png)).toBe(true);
    expect(h.client.takeModelReads()).toEqual({ drive_images_read_failed: 2 });
  });

  test("listFiles logs folders skipped by name and by exclusion", async () => {
    const h = harness(
      (req) =>
        String(req.params.q).startsWith("'root'")
          ? {
              files: [
                { id: "x", name: "X", mimeType: FOLDER, modifiedTime: "t" },
                { id: "v", name: ".venv", mimeType: FOLDER, modifiedTime: "t" },
              ],
            }
          : { files: [] },
      { exclude: new Set(["x"]), skipFolderNames: new Set([".venv"]) },
    );
    expect(await h.client.listFiles({ folderId: "root", label: "Root" })).toEqual([]);
    expect(h.client.unmatchedExclusions()).toEqual([]);
    expect(h.logs).toContainEqual(["drive.folder_excluded", { folderId: "x", path: "X" }]);
    expect(h.logs).toContainEqual([
      "drive.folder_skipped_by_name",
      { folderId: "v", path: ".venv" },
    ]);
  });

  test("an exclusion that resolves to a folder passes and is logged", async () => {
    const h = harness(() => ({ id: "x", mimeType: FOLDER }), { exclude: new Set(["x"]) });
    await h.client.assertExclusionsResolve();
    expect(h.logs).toContainEqual(["drive.exclusion_resolved", { folderId: "x" }]);
  });

  test("getFolder answers the folder, its parents when known, and null on 404", async () => {
    const withParents = harness(() => ({ id: "p", name: "P", mimeType: FOLDER, parents: ["g"] }));
    expect(await withParents.client.getFolder("p")).toEqual({ id: "p", name: "P", parents: ["g"] });
    const top = harness(() => ({ id: "p", name: "P", mimeType: FOLDER }));
    expect(await top.client.getFolder("p")).toEqual({ id: "p", name: "P" });
    const gone = harness(() => {
      throw httpError(404);
    });
    expect(await gone.client.getFolder("p")).toBeNull();
  });

  test("DriveHttpError takes its detail from a JSON error, a text body, or neither", () => {
    expect(httpError(500, { error: { message: "boom" } }).message).toBe(
      "GET /x failed with 500: boom",
    );
    expect(httpError(502, "upstream down").message).toBe("GET /x failed with 502: upstream down");
    expect(httpError(503, 42).message).toBe("GET /x failed with 503");
  });

  test("fetchTransport keeps a non-JSON error body as text, and reads text and bytes", async () => {
    const t = fetchTransport({
      http: async (url) =>
        url.includes("bad")
          ? new Response("<html>gateway</html>", { status: 502 })
          : new Response("body"),
      token: async () => "tok",
      timeoutSignal: () => undefined,
    });
    const req = { params: {}, timeoutMs: 1 } as const;
    const err = await t({ ...req, url: "https://x.test/bad", responseType: "json" }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DriveHttpError);
    expect((err as DriveHttpError).response.data).toBe("<html>gateway</html>");
    expect(await t({ ...req, url: "https://x.test/ok", responseType: "text" })).toEqual({
      data: "body",
    });
    const bytes = await t<ArrayBuffer>({
      ...req,
      url: "https://x.test/ok",
      responseType: "arraybuffer",
    });
    expect(new TextDecoder().decode(bytes.data)).toBe("body");
  });
});
