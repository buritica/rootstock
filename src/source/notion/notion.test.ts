import { describe, expect, test } from "bun:test";
import { contentHashOf } from "../index.ts";
import {
  bodyOf,
  bodyWithAnchors,
  createNotionClient,
  NESTED_OMITTED_MARKER,
  type NotionBlock,
  type NotionClientOptions,
  type NotionHttpClient,
  NotionNotFoundError,
  type NotionPage,
  NotionTrashedError,
  normalizeProperty,
  notionConnector,
  propertiesBody,
  sourceStatusOf,
  TRANSCRIPT_OMITTED_MARKER,
  titleOf,
} from "./index.ts";

type Route = (req: { method: string; path: string; body: unknown }) => Response;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

interface Harness {
  client: NotionHttpClient;
  requests: { method: string; path: string; body: unknown }[];
  logs: [string, Readonly<Record<string, unknown>>][];
  sleeps: number[];
}

function harness(route: Route, o: Partial<NotionClientOptions> = {}): Harness {
  const requests: Harness["requests"] = [];
  const logs: Harness["logs"] = [];
  const sleeps: number[] = [];
  const client = createNotionClient({
    token: "t",
    http: async (url, init) => {
      const u = new URL(url);
      const req = {
        method: init.method ?? "GET",
        path: u.pathname.replace(/^\/v1/, "") + u.search,
        body: init.body ? JSON.parse(String(init.body)) : null,
      };
      requests.push(req);
      return route(req);
    },
    limiter: { take: async () => {} },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    nowMs: () => Date.parse("2026-03-01T00:00:00.000Z"),
    timeoutSignal: () => undefined,
    log: (e, f) => logs.push([e, f]),
    ...o,
  });
  return { client, requests, logs, sleeps };
}

const rt = (text: string, href?: string) => ({
  plain_text: text,
  href: href ?? null,
  type: "text",
});
const block = (id: string, type: string, payload: object, hasChildren = false) => ({
  id,
  type,
  has_children: hasChildren,
  [type]: payload,
});

/** Serves `/blocks/<id>/children` from a map of pages of results. */
function blocksRoute(
  children: Record<string, unknown[][]>,
  errors: Record<string, () => Response> = {},
) {
  return (req: { path: string }) => {
    const m = /^\/blocks\/([^/?]+)\/children/.exec(req.path);
    if (!m) return json({ object: "error" }, 404);
    const id = m[1] as string;
    const err = errors[id];
    if (err) return err();
    const pages = children[id] ?? [[]];
    const cursor = new URLSearchParams(req.path.split("?")[1]).get("start_cursor");
    const i = cursor === null ? 0 : Number(cursor);
    return json({
      results: pages[i] ?? [],
      has_more: i + 1 < pages.length,
      next_cursor: i + 1 < pages.length ? String(i + 1) : null,
    });
  };
}

const TREE = {
  page: [
    [
      block("h1", "heading_1", { rich_text: [rt("Title")] }),
      block("b1", "bulleted_list_item", { rich_text: [rt("outer")] }, true),
    ],
    [
      block("t1", "to_do", { rich_text: [rt("done")], checked: true }),
      block("c1", "code", { rich_text: [rt("let x = 1")], language: "ts" }),
      block("img", "image", { caption: [rt("a chart")] }),
      block("cp", "child_page", { title: "Sub page" }, true),
      block("dv", "divider", {}),
    ],
  ],
  b1: [[block("b2", "bulleted_list_item", { rich_text: [rt("inner")] })]],
};

describe("fetchBlocks", () => {
  test("silent plain walk: nested text in reading order, child pages not entered, blocks carry only the four fields", async () => {
    const h = harness(blocksRoute(TREE), { blocks: { omissions: "silent" } });
    const blocks = await h.client.fetchBlocks("page");
    expect(blocks.map((b) => [b.id, b.plainText])).toEqual([
      ["h1", "Title"],
      ["b1", "outer"],
      ["b2", "inner"],
      ["t1", "done"],
      ["c1", "let x = 1"],
      ["img", ""],
      ["cp", "Sub page"],
      ["dv", ""],
    ]);
    for (const b of blocks) expect(Object.keys(b)).toEqual(["id", "type", "plainText", "mentions"]);
    expect(h.requests.map((r) => r.path)).toEqual([
      "/blocks/page/children?page_size=100",
      "/blocks/b1/children?page_size=100",
      "/blocks/page/children?page_size=100&start_cursor=1",
    ]);
    expect(bodyOf(blocks)).toBe("# Title\n\nouter\n\ninner\n\ndone\n\nlet x = 1\n\nSub page");
  });

  test("visible markdown walk: markers for what was not read, markup for lists, to-dos, code, dividers", async () => {
    const h = harness(blocksRoute(TREE), { blocks: { markup: "markdown" } });
    const blocks = await h.client.fetchBlocks("page");
    expect(blocks.find((b) => b.id === "img")).toMatchObject({
      plainText: "_[unsupported block: image]_ a chart",
      omitted: "unsupported",
    });
    expect(bodyOf(blocks, { markup: "markdown" })).toBe(
      [
        "# Title",
        "- outer",
        "  - inner",
        "- [x] done",
        "```ts\nlet x = 1\n```",
        "_[unsupported block: image]_ a chart",
        "Sub page",
        "---",
      ].join("\n\n"),
    );
  });

  test("depth limit, refused and unshared subtrees: the walk goes on, logs once per page, and marks each when visible", async () => {
    const children = {
      page: [
        [
          block("deep", "toggle", { rich_text: [rt("deep")] }, true),
          block("ai", "ai_block", { rich_text: [rt("ai")] }, true),
          block("sync", "synced_block", {}, true),
          block("after", "paragraph", { rich_text: [rt("after")] }),
        ],
      ],
      deep: [[block("deeper", "paragraph", { rich_text: [rt("deeper")] }, true)]],
    };
    const errors = {
      ai: () =>
        json(
          { message: "Block type ai_block is not supported via the API for your bot type" },
          400,
        ),
      sync: () =>
        json(
          {
            code: "object_not_found",
            message: "Make sure the relevant pages and databases are shared with your integration",
          },
          404,
        ),
    };
    for (const omissions of ["visible", "silent"] as const) {
      const h = harness(blocksRoute(children, errors), { blocks: { maxDepth: 2, omissions } });
      const blocks = await h.client.fetchBlocks("page");
      const markers = blocks.filter((b) => b.type === "omission").map((b) => [b.id, b.omitted]);
      expect(markers).toEqual(
        omissions === "visible"
          ? [
              ["deeper:omitted", "depth"],
              ["ai:omitted", "refused"],
              ["sync:omitted", "inaccessible"],
            ]
          : [],
      );
      expect(blocks.at(-1)?.id).toBe("after");
      expect(h.logs.map(([e]) => e)).toEqual([
        "notion.blocks_truncated",
        "notion.blocks_unsupported",
        "notion.blocks_inaccessible",
      ]);
    }
  });

  test("a malformed listing entry is skipped and logged once; the rest still read", async () => {
    const h = harness(
      blocksRoute({
        page: [
          [
            null,
            7,
            "x",
            { id: "e", type: 5 },
            { id: "", type: "paragraph" },
            block("ok", "paragraph", { rich_text: [rt("kept")] }),
          ],
        ],
      }),
    );
    const blocks = await h.client.fetchBlocks("page");
    expect(blocks.map((b) => b.id)).toEqual(["ok"]);
    expect(h.logs).toEqual([
      ["notion.blocks_malformed", expect.objectContaining({ page: "page", droppedEntries: 5 })],
    ]);
  });

  test("a results that is not a list throws, never reads as an empty page", async () => {
    for (const results of [{ a: 1 }, "abc", null]) {
      const h = harness(() => json({ results, has_more: false, next_cursor: null }));
      await expect(h.client.fetchBlocks("page")).rejects.toThrow("results that is not a list");
    }
  });

  test("malformed rich text reads as text: non-array runs, null runs, non-string plain_text and href", async () => {
    const h = harness(
      blocksRoute({
        page: [
          [
            block("a", "paragraph", { rich_text: "nope" }),
            block("b", "paragraph", { rich_text: [null, { plain_text: 5 }, rt("ok")] }),
            block("h", "paragraph", { rich_text: [{ plain_text: "x", href: { u: 1 } }] }),
            block("d", "table_row", { cells: "nope" }),
            block("t", "table_row", { cells: [[null, rt("cell")], "nope"] }),
          ],
        ],
      }),
    );
    const blocks = await h.client.fetchBlocks("page");
    const text = (id: string) => blocks.find((x) => x.id === id)?.plainText;
    expect(text("b")).toBe("ok");
    expect(text("h")).toBe("x");
    expect(text("t")).toBe("cell | ");
    expect([text("a"), text("d")]).toEqual(["", ""]);
  });

  test("a payload is read from the block's own property only, and must be an object", async () => {
    const h = harness(
      blocksRoute({
        page: [
          [
            { id: "c", type: "paragraph", paragraph: "nope" },
            { id: "f", type: "toString" },
            { id: "g", type: "constructor", constructor: { rich_text: [rt("ctor")] } },
          ],
        ],
      }),
    );
    const blocks = await h.client.fetchBlocks("page");
    expect(blocks.find((x) => x.id === "f")?.plainText).toBe("_[unsupported block: toString]_");
    expect(blocks.find((x) => x.id === "g")?.plainText).toBe("ctor");
    expect(blocks.find((x) => x.id === "c")?.plainText).toBe("");
    expect(bodyOf(blocks)).not.toContain("function");
  });

  test("a mention from a malformed run is dropped, never a non-string user id", async () => {
    const m = (mention: unknown) => ({ plain_text: "@", type: "mention", mention });
    const h = harness(
      blocksRoute({
        page: [
          [
            block("p", "paragraph", {
              rich_text: [
                m("nope"),
                m({ type: "user", user: "nope" }),
                m({ type: "user", user: { id: 42 } }),
                m({ type: "user", user: { id: "u1" } }),
              ],
            }),
          ],
        ],
      }),
    );
    const blocks = await h.client.fetchBlocks("page");
    expect(blocks[0]?.mentions).toEqual([{ type: "user", userId: "u1" }]);
  });

  test("listings throw on a non-list results; data source rows and titles survive bad entries", async () => {
    const broken = harness(() => json({ results: { a: 1 }, has_more: false, next_cursor: null }));
    await expect(broken.client.queryEdited("d", null)).rejects.toThrow("not a list");
    await expect(broken.client.searchDataSources(null)).rejects.toThrow("not a list");
    const h = harness(() =>
      json({
        results: [null, { id: 5 }, { id: "s", title: [null, { plain_text: 5 }, rt("Tasks")] }],
        has_more: false,
        next_cursor: null,
      }),
    );
    const sources = await h.client.searchDataSources(null);
    expect(sources.results.map((r) => r.title)).toEqual(["Tasks"]);
    expect(h.logs).toEqual([["notion.data_sources_malformed", { droppedRows: 2 }]]);
  });

  test("blocks read from malformed rich text are counted as lossy on the page's one log line", async () => {
    const h = harness(
      blocksRoute({
        page: [
          [
            block("a", "paragraph", { rich_text: [null, rt("x")] }),
            block("b", "paragraph", { rich_text: [rt("fine", "https://x.test")] }),
            { id: "c", type: "paragraph", paragraph: "nope" },
            block("d", "table_row", { cells: [[rt("ok")], "nope"] }),
            null,
          ],
        ],
      }),
    );
    await h.client.fetchBlocks("page");
    expect(h.logs).toEqual([
      [
        "notion.blocks_malformed",
        expect.objectContaining({ page: "page", droppedEntries: 1, lossyBlocks: 3 }),
      ],
    ]);
  });

  test("a transcription block with non-string container ids labels nothing and is logged", async () => {
    const h = harness(
      blocksRoute({
        page: [
          [
            block("tr", "transcription", {
              children: { notes_block_id: 5, transcript_block_id: {} },
            }),
          ],
        ],
      }),
    );
    await h.client.fetchBlocks("page");
    expect(h.logs.map(([e]) => e)).toEqual(["notion.transcription_unlabelled"]);
  });

  test("a 404 on the page itself still throws", async () => {
    const h = harness(() => json({ code: "object_not_found" }, 404));
    await expect(h.client.fetchBlocks("gone")).rejects.toBeInstanceOf(NotionNotFoundError);
  });

  test("meeting notes: the transcription's containers get Notes and Transcript headings, anchored to the container", async () => {
    const children = {
      page: [
        [
          block(
            "tr",
            "transcription",
            { children: { notes_block_id: "n-1", transcript_block_id: "x-1" } },
            true,
          ),
        ],
      ],
      tr: [
        [
          block("n-1", "paragraph", { rich_text: [] }, true),
          block("x-1", "paragraph", { rich_text: [] }, true),
        ],
      ],
      "n-1": [[block("n2", "paragraph", { rich_text: [rt("note")] })]],
      "x-1": [[block("x2", "paragraph", { rich_text: [rt("speech")] })]],
    };
    const h = harness(blocksRoute(children));
    const { body, anchors } = bodyWithAnchors(await h.client.fetchBlocks("page"));
    expect(body).toBe("## Notes\n\nnote\n\n## Transcript\n\nspeech");
    expect(anchors).toEqual([
      [0, "n1"],
      [16, "x1"],
    ]);
  });

  test('meeting notes with transcripts: "skip": notes kept, the transcript container is never requested', async () => {
    const children = {
      page: [
        [
          block(
            "tr",
            "transcription",
            { children: { notes_block_id: "n-1", transcript_block_id: "x-1" } },
            true,
          ),
          block("after", "paragraph", { rich_text: [rt("after")] }),
        ],
      ],
      tr: [
        [
          block("n-1", "paragraph", { rich_text: [] }, true),
          block("x-1", "paragraph", { rich_text: [] }, true),
        ],
      ],
      "n-1": [[block("n2", "paragraph", { rich_text: [rt("note")] })]],
      "x-1": [[block("x2", "paragraph", { rich_text: [rt("speech")] })]],
    };
    for (const omissions of ["visible", "silent"] as const) {
      const h = harness(blocksRoute(children), { blocks: { transcripts: "skip", omissions } });
      const blocks = await h.client.fetchBlocks("page");
      const { body } = bodyWithAnchors(blocks);
      expect(body).not.toContain("speech");
      expect(body).not.toContain("Transcript");
      expect(body).toContain("## Notes\n\nnote");
      expect(body).toContain("after");
      expect(h.requests.some((r) => r.path.startsWith("/blocks/x-1/"))).toBe(false);
      const marked = blocks.filter((b) => b.omitted === "transcript");
      expect(marked.length).toBe(omissions === "visible" ? 1 : 0);
      // Labelled as a transcript, never as cut-off notes.
      expect(body.includes(TRANSCRIPT_OMITTED_MARKER)).toBe(omissions === "visible");
      expect(body).not.toContain(NESTED_OMITTED_MARKER);
    }
  });

  test("links keep their URL, split runs join, a bare URL stays bare; user mentions are collected", async () => {
    const children = {
      page: [
        [
          block("p", "paragraph", {
            rich_text: [
              rt("see "),
              rt("the ", "https://a.example/doc"),
              rt("doc", "https://a.example/doc"),
              rt(" and "),
              rt("https://b.example", "https://b.example"),
              {
                plain_text: "@Ana",
                type: "mention",
                mention: { type: "user", user: { id: "u1" } },
              },
            ],
          }),
        ],
      ],
    };
    const h = harness(blocksRoute(children));
    const [b] = await h.client.fetchBlocks("page");
    expect(b?.plainText).toBe("see [the doc](https://a.example/doc) and https://b.example@Ana");
    expect(b?.mentions).toEqual([{ type: "user", userId: "u1" }]);
  });
});

describe("request envelope", () => {
  test("a 429 waits Retry-After without spending an attempt; a 5xx backs off and retries", async () => {
    let n = 0;
    const h = harness(() => {
      n += 1;
      if (n === 1) return json({}, 429, { "retry-after": "3" });
      if (n === 2) return new Response("<html>bad gateway</html>", { status: 502 });
      return json({ data_sources: [{ id: "ds" }, {}] });
    });
    expect(await h.client.listDataSources("db")).toEqual(["ds"]);
    expect(h.sleeps).toEqual([3000, 2000]);
    expect(h.logs.map(([e]) => e)).toEqual(["notion.rate_limited", "notion.transient"]);
  });

  test("a 4xx fails on the first try with the app's own hint", async () => {
    const h = harness(() => json({ message: "API token is invalid." }, 401), {
      name: "my-ingest",
      wording: { httpHints: { 401: "rotate the token in the vault" } },
    });
    await expect(h.client.fetchPage("p")).rejects.toThrow(
      "notion GET /pages/p failed: 401  — rotate the token in the vault. Notion said:",
    );
    expect(h.requests).toHaveLength(1);
  });

  test("throttled past the budget halts, naming the client", async () => {
    const h = harness(() => json({}, 429), { name: "my-ingest" });
    await expect(h.client.describeDataSource("ds")).rejects.toThrow(
      "my-ingest: GET /data_sources/ds rate-limited 3 times",
    );
  });

  test("every request is a read: GET, or a POST that pages a query or search", async () => {
    const h = harness((req) =>
      req.path.startsWith("/pages/")
        ? json({ id: "p", properties: {} })
        : req.path.startsWith("/blocks/") && !req.path.includes("children")
          ? json({ parent: { type: "page_id", page_id: "x" } })
          : json({ results: [], has_more: false, next_cursor: null, data_sources: [] }),
    );
    const c = h.client;
    await Promise.all([
      c.listDataSources("d"),
      c.query("d", null),
      c.queryEdited("d", null),
      c.describeDataSource("d"),
      c.searchDataSources(null),
      c.searchPages(null),
      c.fetchPage("p"),
      c.fetchBlockParent("b"),
      c.fetchBlocks("p"),
    ]);
    for (const r of h.requests) {
      if (r.method === "GET") continue;
      expect(r.method).toBe("POST");
      expect(r.path).toMatch(/^\/(data_sources\/d\/query|search)$/);
    }
  });
});

describe("pages and properties", () => {
  test("fetchPage normalizes properties, folds archived and in_trash, keeps the parent verbatim, and dates a page with no edit time by the clock", async () => {
    const h = harness(() =>
      json({
        id: "p-1",
        in_trash: true,
        properties: {
          Name: { type: "title", title: [rt("Alpha")] },
          Status: { type: "select", select: { name: "Live" } },
          Files: { type: "files", files: [] },
        },
        parent: { type: "data_source_id", data_source_id: "ds", database_id: "db" },
      }),
    );
    expect(await h.client.fetchPage("p-1")).toEqual({
      id: "p-1",
      url: "https://www.notion.so/p1",
      lastEditedTime: "2026-03-01T00:00:00.000Z",
      archived: true,
      properties: {
        Name: { type: "title", plainText: "Alpha" },
        Status: { type: "select", name: "Live" },
      },
      parent: {
        type: "data_source_id",
        databaseId: "db",
        dataSourceId: "ds",
        pageId: undefined,
        blockId: undefined,
      },
    });
  });

  test("normalizeProperty reads every supported type and drops empty scalars", () => {
    const cases: [unknown, unknown][] = [
      [
        { type: "people", people: [{ id: "u" }, {}] },
        { type: "people", userIds: ["u"] },
      ],
      [
        { type: "date", date: { start: "2026-01-01" } },
        { type: "date", start: "2026-01-01", end: null },
      ],
      [
        { type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] },
        { type: "multi_select", names: ["a", "b"] },
      ],
      [
        { type: "number", number: 0 },
        { type: "scalar", text: "0" },
      ],
      [{ type: "checkbox", checkbox: false }, null],
      [
        { type: "checkbox", checkbox: true },
        { type: "scalar", text: "yes" },
      ],
      [
        { type: "unique_id", unique_id: { prefix: "T", number: 7 } },
        { type: "scalar", text: "T-7" },
      ],
      [
        { type: "formula", formula: { type: "boolean", boolean: false } },
        { type: "scalar", text: "false" },
      ],
      [
        {
          type: "rollup",
          rollup: {
            type: "array",
            array: [
              { type: "title", title: [rt("x")] },
              { type: "number", number: 2 },
            ],
          },
        },
        { type: "scalar", text: "x, 2" },
      ],
      [{ type: "email", email: "  " }, null],
      [{ type: "button" }, null],
    ];
    for (const [raw, want] of cases) expect(normalizeProperty(raw)).toEqual(want as never);
  });

  test("title, status and properties body read by type", () => {
    const page: NotionPage = {
      id: "p",
      url: "u",
      lastEditedTime: "t",
      properties: {
        Lang: { type: "select", name: "es" },
        Status: { type: "select", name: "Draft" },
        Name: { type: "title", plainText: "  " },
        Owner: { type: "people", userIds: ["u1", "u2"] },
        Note: { type: "rich_text", plainText: " hi " },
      },
    };
    expect(titleOf(page)).toBe("(untitled)");
    expect(titleOf(page, "untitled page")).toBe("untitled page");
    expect(sourceStatusOf(page)).toBe("Draft");
    expect(propertiesBody(page, new Map([["u2", "Bea"]]))).toBe(
      "Lang: es\nStatus: Draft\nOwner: Bea\nNote: hi",
    );
  });

  test("markdown quotes every line and numbers list items as 1.", () => {
    const blocks: NotionBlock[] = [
      { id: "q", type: "quote", plainText: "one\ntwo", mentions: [] },
      { id: "n", type: "numbered_list_item", plainText: "first", mentions: [], depth: 1 },
      { id: "m", type: "numbered_list_item", plainText: "sub", mentions: [], depth: 2 },
    ];
    expect(bodyOf(blocks, { markup: "markdown" })).toBe("> one\n> two\n\n1. first\n\n  1. sub");
  });

  test("plain markup ignores markdown-only fields, so a plain body never changes with them", () => {
    const blocks: NotionBlock[] = [
      { id: "a", type: "to_do", plainText: "x", mentions: [], checked: true, depth: 2 },
      { id: "b", type: "divider", plainText: "", mentions: [] },
    ];
    expect(bodyOf(blocks)).toBe("x");
  });
});

describe("notionConnector", () => {
  const page = (id: string, edited: string, extra: Partial<NotionPage> = {}): NotionPage => ({
    id,
    url: `https://n.example/${id}`,
    lastEditedTime: edited,
    properties: { Name: { type: "title", plainText: id.toUpperCase() } },
    parent: { type: "data_source_id", dataSourceId: "ds" },
    ...extra,
  });
  function fakeClient(pages: NotionPage[][], malformed = 0) {
    const calls: string[] = [];
    const client: Pick<NotionHttpClient, "queryEdited" | "fetchPage" | "fetchBlocks"> = {
      async queryEdited(_ds, cursor) {
        calls.push(`query ${cursor}`);
        const i = cursor === null ? 0 : Number(cursor);
        return {
          malformed: i === 0 ? malformed : 0,
          results: pages[i] ?? [],
          hasMore: i + 1 < pages.length,
          nextCursor: i + 1 < pages.length ? String(i + 1) : null,
        };
      },
      async fetchPage(id) {
        calls.push(`page ${id}`);
        return page(id, "2026-01-01T00:00:00.000Z");
      },
      async fetchBlocks(id) {
        calls.push(`blocks ${id}`);
        return id === "bare"
          ? []
          : [
              { id: "h", type: "heading_2", plainText: "Part", mentions: [] },
              {
                id: "p",
                type: "paragraph",
                plainText: "text",
                mentions: [{ type: "user", userId: "u1" }],
              },
            ];
      },
    };
    return { client, calls };
  }
  const PAGES = [
    [
      page("e", "2026-03-05T10:00:00.000Z"),
      page("trash", "2026-03-05T09:00:00.000Z", { archived: true }),
      page("d", "2026-03-04T10:00:00.000Z"),
    ],
    [
      page("undated", ""),
      page("c", "2026-03-04T10:00:00.000Z"),
      page("b", "2026-03-03T10:00:00.000Z"),
    ],
    [page("a", "2026-03-01T10:00:00.000Z")],
  ];

  test("from no cursor: every live row, oldest first, an undated row pinned first; trashed rows gone", async () => {
    const { client } = fakeClient(PAGES);
    const listing = await notionConnector({ client, dataSourceId: "ds" }).list(null, "incremental");
    expect(listing.refs.map((r) => [r.externalId, r.cursor])).toEqual([
      ["undated", "1970-01-01T00:00:00.000Z"],
      ["a", "2026-03-01T10:00:00.000Z"],
      ["b", "2026-03-03T10:00:00.000Z"],
      ["c", "2026-03-04T10:00:00.000Z"],
      ["d", "2026-03-04T10:00:00.000Z"],
      ["e", "2026-03-05T10:00:00.000Z"],
    ]);
    expect(listing.excluded).toBeUndefined();
    expect(listing.complete).toBe(true);
    expect(listing.gone).toEqual(["trash"]);
  });

  test("from a watermark: stops at the first older row, keeps the watermark's own minute (>=)", async () => {
    const { client, calls } = fakeClient(PAGES);
    const listing = await notionConnector({ client, dataSourceId: "ds" }).list(
      "2026-03-04T10:00:00.000Z",
      "incremental",
    );
    expect(listing.refs.map((r) => r.externalId)).toEqual(["undated", "c", "d", "e"]);
    expect(listing.complete).toEqual({ complete: false, reason: "listed from a watermark" });
    expect(listing.refs[0]?.cursor).toBe("2026-03-04T10:00:00.000Z");
    expect(calls).toEqual(["query null", "query 1"]);
  });

  test("malformed rows are excluded, so the listing cannot archive; a walk past the ceiling refuses", async () => {
    const { client } = fakeClient(PAGES, 2);
    const listing = await notionConnector({ client, dataSourceId: "ds" }).list(null, "incremental");
    expect(listing.excluded).toEqual([{ reason: "malformed row", count: 2 }]);
    expect(listing.complete).toEqual({ complete: false, reason: "2 malformed rows" });
    await expect(
      notionConnector({ client, dataSourceId: "ds", maxQueryPages: 2 }).list(null, "incremental"),
    ).rejects.toThrow("walk exceeded 2 query pages");
  });

  test("fetch: listed page reused, body and meta from the blocks, hash over every field the mapping reads", async () => {
    const { client, calls } = fakeClient(PAGES);
    const c = notionConnector({ client, dataSourceId: "ds" });
    const [ref] = (await c.list("2026-03-05T10:00:00.000Z", "incremental")).refs;
    calls.length = 0;
    const r = await c.fetch(ref as never);
    expect(calls).toEqual(["blocks e"]);
    expect(r).toMatchObject({
      nativeId: "e",
      title: "E",
      body: "## Part\n\ntext",
      url: "https://n.example/e",
      updatedAt: "2026-03-05T10:00:00.000Z",
      meta: {
        mentions: ["u1"],
        anchors: [[0, "h"]],
        parent: { type: "data_source_id", dataSourceId: "ds" },
      },
    });
    expect(r.contentHash).toBe(contentHashOf(r));
  });

  test("fetch: a page read on a cache miss that is in the trash is refused", async () => {
    const { client } = fakeClient(PAGES);
    const c = notionConnector({
      client: { ...client, fetchPage: async (id) => page(id, "t", { archived: true }) },
      dataSourceId: "ds",
    });
    const err = await c.fetch({ externalId: "gone", cursor: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotionTrashedError);
    expect((err as Error).message).toContain("in Notion's trash");
    expect(c.classify?.(err)).toBe("gone");
  });

  test("classify: trashed and not-found are gone, anything else transient", () => {
    const c = notionConnector({ client: fakeClient(PAGES).client, dataSourceId: "ds" });
    expect(c.classify?.(new NotionTrashedError("ds", "p"))).toBe("gone");
    expect(c.classify?.(new NotionNotFoundError("page p"))).toBe("gone");
    expect(c.classify?.(new Error("502 bad gateway"))).toBe("transient");
    expect(c.classify?.("not an error")).toBe("transient");
  });

  /** A connector whose page read answers live, archived, not found, or a transient error by id. */
  function readerConnector() {
    const { client } = fakeClient(PAGES);
    return notionConnector({
      client: {
        ...client,
        fetchPage: async (id) => {
          if (id === "missing") throw new NotionNotFoundError(`page ${id}`);
          if (id === "flaky") throw new Error("502 bad gateway");
          return page(id, "2026-01-01T00:00:00.000Z", { archived: id === "trashed" });
        },
      },
      dataSourceId: "ds",
    });
  }

  test("confirm: live is present; archived and not-found are gone; another error is unknown", async () => {
    const c = readerConnector();
    expect(await c.confirm?.("live")).toBe("present");
    expect(await c.confirm?.("trashed")).toBe("gone");
    expect(await c.confirm?.("missing")).toBe("gone");
    expect(await c.confirm?.("flaky")).toBe("unknown");
  });

  test("refOf: live is a ref; archived and not-found are null; another error rethrows", async () => {
    const c = readerConnector();
    expect(await c.refOf?.("live")).toEqual({ externalId: "live", cursor: null });
    expect(await c.refOf?.("trashed")).toBeNull();
    expect(await c.refOf?.("missing")).toBeNull();
    await expect(c.refOf?.("flaky")).rejects.toThrow("502 bad gateway");
  });

  test("fetch: an unlisted id reads its page; a bodyless row's body is its properties", async () => {
    const { client, calls } = fakeClient(PAGES);
    const r = await notionConnector({ client, dataSourceId: "ds" }).fetch({
      externalId: "bare",
      cursor: null,
    });
    expect(calls).toEqual(["page bare", "blocks bare"]);
    expect(r.body).toBe("");
    const withProps = fakeClient(PAGES);
    const p = await notionConnector({
      client: {
        ...withProps.client,
        fetchPage: async () => ({
          ...page("bare", "t"),
          properties: {
            Name: { type: "title", plainText: "B" },
            Use: { type: "rich_text", plainText: "design" },
          },
        }),
      },
      dataSourceId: "ds",
    }).fetch({ externalId: "bare", cursor: null });
    expect(p.body).toBe("Use: design");
  });
});

describe("raw reads", () => {
  test("queryRaw sends the app's body with our cursor and returns rows as sent", async () => {
    const row = { id: "p1", properties: { Name: { type: "title", title: [] } }, extra: 1 };
    const h = harness(() => json({ results: [row, null, 7], has_more: true, next_cursor: "c2" }));
    const body = { filter: { timestamp: "last_edited_time" }, sorts: [], start_cursor: "stale" };
    const page = await h.client.queryRaw("ds", body, "c1");
    expect(h.requests[0]).toEqual({
      method: "POST",
      path: "/data_sources/ds/query",
      body: { filter: { timestamp: "last_edited_time" }, sorts: [], start_cursor: "c1" },
    });
    expect(page).toEqual({ results: [row], malformed: 2, hasMore: true, nextCursor: "c2" });
    // Dropped entries are not silent: one log line names the listing and page.
    expect(h.logs).toContainEqual([
      "notion.raw_malformed",
      { path: "/data_sources/ds/query", cursor: "c1", droppedEntries: 2 },
    ]);
    // The caller's body is not mutated, so it can be reused across a cursor loop.
    expect(body.start_cursor).toBe("stale");
    await h.client.queryRaw("ds", { page_size: 10 }, null);
    expect(h.requests[1]?.body).toEqual({ page_size: 10 });
    // A null cursor is page one, even when the app's body still names a cursor.
    await h.client.queryRaw("ds", body, null);
    expect(h.requests[2]?.body).toEqual({ filter: { timestamp: "last_edited_time" }, sorts: [] });
  });

  test("a has_more with no cursor throws, as does a non-list results", async () => {
    for (const next_cursor of [null, "", 7]) {
      const h = harness(() => json({ results: [], has_more: true, next_cursor }));
      await expect(h.client.listChildrenRaw("b", "c9")).rejects.toThrow(
        "no next_cursor (asked with cursor c9)",
      );
    }
    // The end is the end: a stray cursor beside has_more false is not handed on.
    const end = harness(() => json({ results: [], has_more: false, next_cursor: "stray" }));
    expect(await end.client.listUsers(null)).toEqual({
      results: [],
      malformed: 0,
      hasMore: false,
      nextCursor: null,
    });
    const broken = harness(() => json({ results: "x" }));
    await expect(broken.client.queryRaw("ds", {}, null)).rejects.toThrow("not a list");
    await expect(broken.client.listUsers(null)).rejects.toThrow("not a list");
  });

  test("children and users page with a cursor; ids are one encoded path segment", async () => {
    const h = harness(() => json({ results: [{ id: "u", type: "person" }], has_more: false }));
    await h.client.listChildrenRaw("b1", "a b");
    await h.client.listUsers("n/1");
    await h.client.fetchPageRaw("../users?x=1");
    expect(h.requests.map((r) => r.path)).toEqual([
      "/blocks/b1/children?page_size=100&start_cursor=a%20b",
      "/users?page_size=100&start_cursor=n%2F1",
      "/pages/..%2Fusers%3Fx%3D1",
    ]);
    await expect(h.client.fetchPageRaw("")).rejects.toThrow("names no object");
    for (const dots of [".", ".."]) {
      await expect(h.client.fetchPageRaw(dots)).rejects.toThrow("names no object");
      await expect(h.client.listChildrenRaw(dots, null)).rejects.toThrow("names no object");
    }
  });

  test("fetchPageRaw returns the page as sent; a 404 is NotionNotFoundError", async () => {
    const page = { id: "p", properties: { Status: { select: { name: "Done" } } } };
    expect(await harness(() => json(page)).client.fetchPageRaw("p")).toEqual(page);
    await expect(harness(() => json([1])).client.fetchPageRaw("p")).rejects.toThrow(
      "not an object",
    );
    const gone = harness(() => json({ message: "gone" }, 404)).client.fetchPageRaw("p");
    await expect(gone).rejects.toBeInstanceOf(NotionNotFoundError);
    await expect(gone).rejects.toThrow("wrong id, or the integration cannot see it");
  });

  test("a 403 on /users names the missing capability, not sharing", async () => {
    const denied = harness(() => json({ message: "no" }, 403)).client.listUsers(null);
    await expect(denied).rejects.toThrow("Read user information");
  });
});
