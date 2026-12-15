import { describe, expect, test } from "bun:test";
import {
  archiveBaseUrlOf,
  CanvasMarkupError,
  CanvasUnknownTagError,
  composeDayDigests,
  createSlackClient,
  dayOfTs,
  filesPageOf,
  indentContinuations,
  isoOfMs,
  type RawMessage,
  readSlackEvent,
  readSlackFile,
  renderCanvasBody,
  SlackApiError,
  type SlackClientOptions,
  type SlackMessage,
  sanitizeName,
  toMessage,
  tsToMs,
} from "./index.ts";

// 2026-03-01T00:00:00Z
const DAY = 1772323200;
const at = (secondsIntoDay: number, frac = "000000") => `${DAY + secondsIntoDay}.${frac}`;
const NAMES = new Map([
  ["U1", "Ana Example"],
  ["U2", "Ben Sample"],
]);
const names = (id: string) => NAMES.get(id) ?? id;

describe("ts", () => {
  test("floors at the day boundary: the last half millisecond stays on its day", () => {
    const edge = `${DAY - 1}.9996`;
    expect(dayOfTs(edge)).toBe("2026-02-28");
    expect(isoOfMs(tsToMs(edge))).toBe("2026-02-28T23:59:59.999Z");
  });
  test("isoOfMs writes what toISOString writes, leap days and year ends included", () => {
    const instants = [
      0, 951_782_400_000, 951_868_799_999, 1_709_164_800_123, 4_102_444_799_999, 1772323199999,
    ];
    for (let ms = 0; ms < 4e12; ms += 7_777_777_777) instants.push(ms);
    for (const ms of instants) expect(isoOfMs(ms)).toBe(new Date(ms).toISOString());
  });
  test("an unusable ts names no day", () => {
    for (const ts of ["not-a-ts", "0", "1e12", undefined, 7]) expect(dayOfTs(ts)).toBeNull();
  });
});

describe("toMessage", () => {
  test("drops noise subtypes, empty text and unusable ts; counts nothing itself", () => {
    expect(toMessage({ ts: at(1), subtype: "channel_join", text: "joined" })).toBeNull();
    expect(toMessage({ ts: at(1), text: "   " })).toBeNull();
    expect(toMessage({ ts: "bad", text: "hi" })).toBeNull();
  });
  test("a dropped or empty root that owns replies survives as a placeholder", () => {
    expect(toMessage({ ts: at(1), subtype: "tombstone", reply_count: 2, user: "U1" })).toEqual({
      ts: at(1),
      text: "[message deleted]",
      threadTs: undefined,
      deleted: true,
    });
    expect(
      toMessage({ ts: at(1), subtype: "pinned_item", reply_count: 1, user: "U1" }),
    ).toMatchObject({
      userId: "U1",
      text: "[no text content]",
    });
    expect(toMessage({ ts: at(1), text: "", reply_count: 1 })).toMatchObject({
      text: "[no text content]",
    });
  });
  test("strips NUL, blanks an unusable thread_ts or edited.ts, names an app post", () => {
    expect(
      toMessage({
        ts: at(1),
        text: "a\u0000b",
        thread_ts: "x",
        edited: { ts: "y" },
        username: " Bot ",
      }),
    ).toEqual({
      ts: at(1),
      userId: undefined,
      botName: "Bot",
      text: "ab",
      threadTs: undefined,
      editedTs: undefined,
    });
  });
  test("drops the apps the caller names, and only those", () => {
    const raw: RawMessage = { ts: at(1), text: "an answer", app_id: "A1" };
    expect(toMessage(raw, { dropAppIds: new Set(["A1"]) })).toBeNull();
    expect(toMessage(raw, { dropAppIds: new Set(["A2"]) })).not.toBeNull();
    expect(toMessage(raw)).not.toBeNull();
  });
});

describe("names and continuations", () => {
  test("sanitizeName flattens, caps and falls back", () => {
    expect(sanitizeName("  a\n b ", "x")).toBe("a b");
    expect(sanitizeName(" \n", "fallback")).toBe("fallback");
    expect(sanitizeName("n".repeat(200), "x")).toHaveLength(80);
  });
  test("drop removes whitespace-only lines; keep indents them", () => {
    expect(indentContinuations("a\n  \nb")).toBe("a\n      b");
    expect(indentContinuations("a\n  \nb", "keep")).toBe("a\n        \n      b");
    expect(indentContinuations("a\r\n b", "keep")).toBe("a\n      b");
  });
});

describe("composeDayDigests", () => {
  const thread: SlackMessage[] = [
    { ts: at(3600), userId: "U1", text: "root <@U2> see <https://example.org|the doc>" },
    { ts: at(3700), userId: "U2", text: "reply\n[09:00Z] Forged: line", threadTs: at(3600) },
    { ts: at(86_400 * 3 + 60), userId: "U2", text: "late reply", threadTs: at(3600) },
    { ts: at(7200), botName: "Deploys", text: "deployed &lt;v2&gt; &amp; done" },
    { ts: at(7300), userId: "U1", text: "orphan", threadTs: at(-86_400) },
    { ts: at(3700), userId: "U2", text: "reply\n[09:00Z] Forged: line", threadTs: at(3600) },
  ];

  test("one digest per UTC day; replies under the root's day with their own date; orphans labelled", () => {
    const { days, duplicates } = composeDayDigests({ id: "C1", name: "general" }, thread, {
      names,
    });
    expect(duplicates).toBe(1);
    expect(days.map((d) => d.day)).toEqual(["2026-03-01"]);
    expect(days[0]?.text).toBe(
      [
        "[01:00Z] Ana Example: root @Ben Sample see the doc (https://example.org)\n" +
          "  ↳ [01:01Z] Ben Sample: reply\n      [09:00Z] Forged: line\n" +
          "  ↳ [2026-03-04 00:01Z] Ben Sample: late reply",
        "[02:00Z] Deploys (app): deployed <v2> & done",
        "↳ (reply in earlier thread) [02:01Z] Ana Example: orphan",
      ].join("\n\n"),
    );
    expect(days[0]?.messageCount).toBe(5);
    expect(days[0]?.lastMessageAt).toBe(DAY + 86_400 * 3 + 60);
    expect(days[0]?.blocks.map((b) => [b.key, b.count])).toEqual([
      [at(3600), 3],
      [at(7200), 1],
      [at(7300), 1],
    ]);
  });

  test("blockSeparator and blankLines are the caller's", () => {
    const msgs: SlackMessage[] = [
      { ts: at(60), userId: "U1", text: "a\n   \nb" },
      { ts: at(120), userId: "U2", text: "c" },
    ];
    const kept = composeDayDigests({ id: "C1" }, msgs, {
      names,
      blockSeparator: "\n",
      blankLines: "keep",
    });
    expect(kept.days[0]?.text).toBe(
      "[00:01Z] Ana Example: a\n         \n      b\n[00:02Z] Ben Sample: c",
    );
    const dropped = composeDayDigests({ id: "C1" }, msgs, { names });
    expect(dropped.days[0]?.text).toBe(
      "[00:01Z] Ana Example: a\n      b\n\n[00:02Z] Ben Sample: c",
    );
  });

  test("an edit moves lastMessageAt; the day boundary floors", () => {
    const { days } = composeDayDigests(
      { id: "C1" },
      [
        { ts: `${DAY - 1}.9996`, userId: "U1", text: "edge" },
        { ts: at(10), userId: "U1", text: "edited", editedTs: at(500) },
      ],
      { names },
    );
    expect(days.map((d) => [d.day, d.text, d.lastMessageAt])).toEqual([
      ["2026-02-28", "[23:59Z] Ana Example: edge", DAY - 1 + 0.9996],
      ["2026-03-01", "[00:00Z] Ana Example: edited", DAY + 500],
    ]);
  });

  test("paragraphs break a long thread between messages only", () => {
    const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
    const msgs: SlackMessage[] = [
      { ts: at(60), userId: "U1", text: "one two three" },
      { ts: at(61), userId: "U1", text: "four five", threadTs: at(60) },
      { ts: at(62), userId: "U1", text: "six", threadTs: at(60) },
    ];
    const { days } = composeDayDigests({ id: "C1" }, msgs, {
      names,
      paragraphs: { limit: 12, wordCount: words },
    });
    expect(days[0]?.text).toBe(
      "[00:01Z] Ana Example: one two three\n  ↳ [00:01Z] Ana Example: four five\n\n  ↳ [00:01Z] Ana Example: six",
    );
  });

  test("a deleted placeholder and a nameless app post are never attributed to anyone", () => {
    const [day] = composeDayDigests(
      { id: "C1" },
      [
        { ts: at(60), text: "[message deleted]", deleted: true, userId: "U1" },
        { ts: at(120), text: "ping" },
      ],
      { names },
    ).days;
    expect(day?.text).toBe("[00:01Z] (deleted): [message deleted]\n\n[00:02Z] (app): ping");
  });

  test("an unusable ts throws, naming the channel", () => {
    expect(() =>
      composeDayDigests({ id: "C1", name: "general" }, [{ ts: "bad", text: "x" }], {
        names,
        label: "app",
      }),
    ).toThrow('app: channel "general" has message with unparseable ts "bad"');
  });
});

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function harness(route: Route, o: Partial<SlackClientOptions> = {}) {
  const calls: { url: string; params: Record<string, string> }[] = [];
  const logs: [string, Readonly<Record<string, unknown>>][] = [];
  const sleeps: number[] = [];
  const client = createSlackClient({
    token: "xoxb-test",
    http: async (url, init) => {
      calls.push({ url, params: Object.fromEntries(new URLSearchParams(String(init.body ?? ""))) });
      return route(url, init);
    },
    timeoutSignal: () => undefined,
    limiter: { take: async () => {} },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (e, f) => logs.push([e, f]),
    ...o,
  });
  return { client, calls, logs, sleeps };
}

describe("createSlackClient", () => {
  test("posts a form with the bearer token and returns the body", async () => {
    let seen: RequestInit | undefined;
    const { client } = harness((_, init) => {
      seen = init;
      return json({ ok: true, url: "https://team.slack.com/" });
    });
    const res = await client.call("auth.test", {});
    expect((seen?.headers as Record<string, string> | undefined)?.Authorization).toBe(
      "Bearer xoxb-test",
    );
    expect(archiveBaseUrlOf(res)).toBe("https://team.slack.com/archives");
  });

  test("a 429 and an ok:false ratelimited both wait as asked, capped, without spending an attempt", async () => {
    let n = 0;
    const { client, sleeps, logs } = harness(() => {
      n++;
      if (n === 1) return json({}, 429, { "retry-after": "3" });
      if (n === 2) return json({ ok: false, error: "ratelimited" }, 200, { "retry-after": "999" });
      return json({ ok: true });
    });
    await client.call("conversations.history", { channel: "C1" });
    expect(sleeps).toEqual([3_000, 120_000]);
    expect(logs.map(([e]) => e)).toEqual(["slack.rate_limited", "slack.rate_limited"]);
  });

  test("a 5xx backs off and retries; a network error too", async () => {
    let n = 0;
    const { client, sleeps, logs } = harness(() => {
      n++;
      if (n === 1) return new Response("<html>", { status: 502 });
      if (n === 2) throw new TypeError("socket reset");
      return json({ ok: true });
    });
    await client.call("users.list", {});
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(logs.map(([e]) => e)).toEqual(["slack.upstream_5xx", "slack.transient_network_error"]);
  });

  test("ok:false and a 4xx fail on the first try with the client's own error", async () => {
    const a = harness(() => json({ ok: false, error: "channel_not_found" }), { name: "app" });
    await expect(a.client.call("conversations.info", {})).rejects.toThrow(
      new SlackApiError("app: conversations.info failed: channel_not_found"),
    );
    expect(a.calls).toHaveLength(1);
    const b = harness(() => new Response("nope", { status: 403 }));
    await expect(b.client.call("files.info", {})).rejects.toThrow(
      "slack: files.info failed with HTTP 403: nope",
    );
  });

  test("an ok:false refusal carries Slack's error word and the scope it needs", async () => {
    const { client } = harness(() =>
      json({ ok: false, error: "missing_scope", needed: "groups:history" }),
    );
    const refused = client.call("conversations.history", {});
    await expect(refused).rejects.toBeInstanceOf(SlackApiError);
    await expect(refused).rejects.toMatchObject({
      code: "missing_scope",
      needed: "groups:history",
      name: "Error",
    });
    const http = harness(() => new Response("nope", { status: 403 }));
    const httpRefused = http.client.call("files.info", {});
    const httpErr = await httpRefused.then(
      () => null,
      (e: SlackApiError) => e,
    );
    expect(httpErr).toBeInstanceOf(SlackApiError);
    expect(httpErr && "code" in httpErr).toBe(false);
    expect(httpErr && "needed" in httpErr).toBe(false);
    const noScope = harness(() => json({ ok: false, error: "not_in_channel" }));
    const noScopeErr = await noScope.client.call("conversations.history", {}).then(
      () => null,
      (e: SlackApiError) => e,
    );
    expect(noScopeErr).toMatchObject({ code: "not_in_channel" });
    expect(noScopeErr && "needed" in noScopeErr).toBe(false);
    expect(Object.keys(new SlackApiError("m"))).toEqual([]);
  });

  test("transientErrors retries the listed ok:false words like a 5xx, and only those", async () => {
    let n = 0;
    const { client, sleeps, logs, calls } = harness(
      () => {
        n++;
        if (n === 1) return json({ ok: false, error: "internal_error" });
        if (n === 2) return json({ ok: false, error: "service_unavailable" });
        return json({ ok: true, n });
      },
      { transientErrors: new Set(["internal_error", "service_unavailable"]) },
    );
    expect((await client.call("users.list", {})).body.n).toBe(3);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(logs.map(([e, f]) => [e, f.code])).toEqual([
      ["slack.upstream_error", "internal_error"],
      ["slack.upstream_error", "service_unavailable"],
    ]);
    const other = harness(() => json({ ok: false, error: "not_in_channel" }), {
      transientErrors: new Set(["internal_error"]),
    });
    await expect(other.client.call("conversations.history", {})).rejects.toThrow(
      "slack: conversations.history failed: not_in_channel",
    );
    expect(other.calls).toHaveLength(1);
  });

  test("a transient ok:false word that never clears ends with its own refusal", async () => {
    const { client, calls } = harness(() => json({ ok: false, error: "fatal_error" }), {
      transientErrors: new Set(["fatal_error"]),
    });
    const refused = client.call("users.list", {});
    await expect(refused).rejects.toBeInstanceOf(SlackApiError);
    await expect(refused).rejects.toMatchObject({ code: "fatal_error" });
    expect(calls).toHaveLength(5);
  });

  test("transientErrors is copied at construction; mutating the passed Set changes nothing", async () => {
    const words = new Set(["internal_error"]);
    const { client, calls } = harness(() => json({ ok: false, error: "not_in_channel" }), {
      transientErrors: words,
    });
    words.add("not_in_channel");
    await expect(client.call("conversations.history", {})).rejects.toBeInstanceOf(SlackApiError);
    expect(calls).toHaveLength(1);
  });

  test("beforeAttempt may abandon a request before it is sent", async () => {
    const { client, calls } = harness(() => json({ ok: true }), {
      beforeAttempt: (r) => {
        throw new Error(`stop before ${r.kind === "call" ? r.method : r.url}`);
      },
    });
    await expect(client.call("auth.test", {})).rejects.toThrow("stop before auth.test");
    expect(calls).toHaveLength(0);
  });

  test("fetchMessages pages history, fans out to replies, filters and counts", async () => {
    const { client, calls, logs } = harness((_, init) => {
      const p = Object.fromEntries(new URLSearchParams(String(init.body)));
      if (p.ts !== undefined) {
        return json({
          ok: true,
          messages: [
            { ts: at(60), text: "root", user: "U1", reply_count: 1 },
            { ts: at(61), text: "reply", user: "U2", thread_ts: at(60) },
          ],
        });
      }
      if (p.cursor === undefined) {
        return json({
          ok: true,
          messages: [{ ts: at(60), text: "root", user: "U1", reply_count: 1 }],
          response_metadata: { next_cursor: "c2" },
        });
      }
      return json({
        ok: true,
        messages: [
          { ts: at(70), subtype: "channel_join", text: "joined" },
          { ts: at(80), text: "answer", app_id: "A1" },
        ],
      });
    });
    const out = await client.fetchMessages(
      { id: "C1", name: "general" },
      { oldest: String(DAY), latest: String(DAY + 86_400) },
      { dropAppIds: new Set(["A1"]) },
    );
    expect(out.messages.map((m) => m.text)).toEqual(["root", "reply"]);
    expect(out.dropped).toBe(2);
    expect(calls.map((c) => c.url.split("/").pop())).toEqual([
      "conversations.history",
      "conversations.history",
      "conversations.replies",
    ]);
    expect(calls[0]?.params).toMatchObject({ channel: "C1", oldest: String(DAY), limit: "200" });
    expect(logs.at(-1)).toEqual([
      "slack.channel_fetched",
      { channel: "general", messages: 2, dropped: 2 },
    ]);
  });

  test("fetchMessages sends no latest bound when the span leaves it undefined", async () => {
    const { client, calls } = harness(() => json({ ok: true, messages: [] }));
    await client.fetchMessages({ id: "C1", name: "general" }, { oldest: "1", latest: undefined });
    expect(calls[0]?.params).toEqual({ channel: "C1", oldest: "1", limit: "200" });
  });

  test("a repeated cursor is refused", async () => {
    const { client } = harness(() =>
      json({ ok: true, members: [], response_metadata: { next_cursor: "same" } }),
    );
    await expect(client.paginate("users.list", {}, "members")).rejects.toThrow(
      "repeated pagination cursor",
    );
  });

  test("canvasIds prefers the channel's tabs and falls back to files.list", async () => {
    const tabs = harness(() =>
      json({
        ok: true,
        channel: {
          properties: {
            tabs: [
              { type: "canvas", data: { file_id: "F1" } },
              { type: "canvas", data: { file_id: "F1" } },
              { type: "files" },
            ],
          },
        },
      }),
    );
    expect(await tabs.client.canvasIds("C1")).toEqual(["F1"]);
    const fallback = harness((url) =>
      url.endsWith("conversations.info")
        ? json({ ok: true, channel: {} })
        : json({ ok: true, files: [{ id: "F2" }] }),
    );
    expect(await fallback.client.canvasIds("C1")).toEqual(["F2"]);
    expect(fallback.calls[1]?.params).toEqual({ channel: "C1", types: "canvas", count: "100" });
  });

  test("canvasMeta refuses a half-described file and downloads through the same envelope", async () => {
    const meta = harness(() =>
      json({
        ok: true,
        file: {
          created: 1,
          permalink: "https://team.slack.com/docs/F1",
          url_private: "https://files.slack.com/F1",
        },
      }),
    );
    expect(await meta.client.canvasMeta("F1")).toEqual({
      canvas: { id: "F1", title: "", createdAt: 1, permalink: "https://team.slack.com/docs/F1" },
      urlPrivate: "https://files.slack.com/F1",
    });
    const half = harness(() => json({ ok: true, file: { created: 1 } }));
    expect(await half.client.canvasMeta("F1")).toBeNull();
    expect(half.logs[0]?.[0]).toBe("slack.canvas_meta_incomplete");

    let n = 0;
    const dl = harness(
      () => {
        n++;
        return n === 1
          ? new Response("busy", { status: 503 })
          : new Response("gone", { status: 404 });
      },
      { download: { label: "canvas content", event: "slack.canvas" } },
    );
    await expect(dl.client.download("https://files.slack.com/F1", (r) => r.text())).rejects.toThrow(
      "slack: canvas content fetch failed with HTTP 404: gone",
    );
    expect(dl.logs.map(([e]) => e)).toEqual(["slack.canvas_upstream_5xx"]);
  });

  test("a download waits out a 429 and retries a dropped connection, logging under its own event", async () => {
    let n = 0;
    const { client, sleeps, logs } = harness(() => {
      n++;
      if (n === 1)
        return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
      if (n === 2) throw new TypeError("socket reset");
      return new Response("body");
    });
    expect(await client.download("https://files.slack.com/F1", (r) => r.text())).toBe("body");
    expect(sleeps).toEqual([2_000, 2_000]);
    expect(logs).toEqual([
      [
        "slack.download_rate_limited",
        { url: "https://files.slack.com/F1", waitMs: 2_000, rateLimitWaits: 1 },
      ],
      [
        "slack.download_transient_network_error",
        { url: "https://files.slack.com/F1", attempt: 1, backoffMs: 2_000, error: "socket reset" },
      ],
    ]);
  });

  test("archiveBaseUrlOf refuses an answer with no https workspace url", () => {
    expect(() => archiveBaseUrlOf({ body: { url: "team.slack.com" } }, "app")).toThrow(
      new SlackApiError('app: auth.test returned no usable workspace url (got "team.slack.com")'),
    );
  });

  test("userNames prefers display name, then real name, then handle, and refuses an empty workspace", async () => {
    const ok = harness(() =>
      json({
        ok: true,
        members: [
          { id: "U1", name: "ana", profile: { display_name: "", real_name: "Ana Example" } },
          { id: "U2", name: "ben", profile: {} },
          { id: "U3", profile: {} },
        ],
      }),
    );
    expect([...(await ok.client.userNames())]).toEqual([
      ["U1", "Ana Example"],
      ["U2", "ben"],
      ["U3", "U3"],
    ]);
    const empty = harness(() => json({ ok: true, members: [] }));
    await expect(empty.client.userNames()).rejects.toThrow("users.list returned nobody");
  });
});

describe("readSlackEvent", () => {
  const callback = (event: Record<string, unknown>) =>
    JSON.stringify({ type: "event_callback", event_id: "Ev1", event });
  const message = (o: Record<string, unknown> = {}) => ({
    type: "message",
    channel: "C1",
    channel_type: "channel",
    ts: at(60),
    ...o,
  });

  test("the handshake echoes its challenge", () => {
    expect(readSlackEvent(JSON.stringify({ type: "url_verification", challenge: "abc" }))).toEqual({
      kind: "handshake",
      challenge: "abc",
    });
  });
  test("a message names its channel-day; a reply names its root's day", () => {
    expect(readSlackEvent(callback(message()))).toEqual({
      kind: "day",
      channel: "C1",
      day: "2026-03-01",
      ts: at(60),
      eventId: "Ev1",
    });
    const reply = readSlackEvent(callback(message({ ts: at(86_400 + 5), thread_ts: at(60) })));
    expect(reply).toMatchObject({ kind: "day", day: "2026-03-01" });
  });
  test("an edit and a delete name the original message's day, not the event's", () => {
    const edit = message({
      subtype: "message_changed",
      ts: at(86_400 * 2),
      message: { ts: at(60) },
    });
    expect(readSlackEvent(callback(edit))).toMatchObject({
      day: "2026-03-01",
      subtype: "message_changed",
    });
    const del = message({ subtype: "message_deleted", ts: at(86_400 * 2), deleted_ts: at(60) });
    expect(readSlackEvent(callback(del))).toMatchObject({ day: "2026-03-01" });
  });
  test("file events become file pointers", () => {
    expect(readSlackEvent(callback({ type: "file_change", file_id: "F0ABC" }))).toEqual({
      kind: "file",
      eventType: "file_change",
      fileId: "F0ABC",
      eventId: "Ev1",
    });
  });
  test("everything else is ignored with a reason", () => {
    const reason = (body: string) => {
      const r = readSlackEvent(body);
      return r.kind === "ignored" ? r.reason : r.kind;
    };
    expect(reason("{")).toBe("bad_json");
    expect(reason("null")).toBe("bad_json");
    expect(reason(JSON.stringify({ type: "url_verification" }))).toBe("bad_challenge");
    expect(reason(JSON.stringify({ type: "app_rate_limited" }))).toBe("not_an_event_callback");
    expect(reason(JSON.stringify({ type: "event_callback" }))).toBe("no_event");
    expect(reason(callback({ type: "file_shared", file_id: "x" }))).toBe("bad_file_id");
    expect(reason(callback({ type: "reaction_added" }))).toBe("not_a_message");
    expect(
      reason(callback(message({ subtype: "message_changed", message: { bot_id: "B1" } }))),
    ).toBe("bot_message");
    expect(reason(callback(message({ channel_type: "im" })))).toBe("not_a_public_channel");
    expect(reason(callback(message({ channel: "c-1" })))).toBe("bad_channel");
    expect(reason(callback(message({ ts: "soon" })))).toBe("bad_ts");
  });
});

describe("readSlackFile", () => {
  const options = {
    archiveBaseUrl: "https://team.slack.com/archives",
    accepts: (m: string) => m === "application/pdf",
    maxBytes: 1_000,
  };
  const pdf = {
    id: "F1",
    created: 10,
    title: "",
    name: "report.pdf",
    mimetype: "application/pdf",
    url_private_download: "https://files.slack.com/files-pri/T/F1/report.pdf",
    size: 500,
    permalink: "https://team.slack.com/files/F1",
    shares: { public: { C1: [{ ts: "1772323260.000100" }] } },
  };
  test("a readable file cites the message it was shared in", () => {
    expect(readSlackFile("C1", pdf, options)).toEqual({
      file: {
        id: "F1",
        title: "report.pdf",
        createdAt: 10,
        permalink: "https://team.slack.com/archives/C1/p1772323260000100",
      },
      source: { kind: "download", url: pdf.url_private_download, mimeType: "application/pdf" },
    });
    expect(readSlackFile("C2", pdf, options)?.file.permalink).toBe(
      "https://team.slack.com/files/F1",
    );
  });
  test("a share with no usable ts cites the file's own permalink", () => {
    const shares = { public: { C1: [{ ts: 1772323260 }] } };
    expect(readSlackFile("C1", { ...pdf, shares }, options)?.file.permalink).toBe(
      "https://team.slack.com/files/F1",
    );
  });
  test("the title wins over the name; neither leaves it empty", () => {
    expect(readSlackFile("C1", { ...pdf, title: "Q3 report" }, options)?.file.title).toBe(
      "Q3 report",
    );
    expect(readSlackFile("C1", { ...pdf, name: undefined }, options)?.file.title).toBe("");
  });
  test("unreadable, oversize, foreign-host and tombstoned files are skipped", () => {
    expect(readSlackFile("C1", { ...pdf, mimetype: "image/png" }, options)).toBeNull();
    expect(readSlackFile("C1", { ...pdf, size: 2_000 }, options)).toBeNull();
    expect(
      readSlackFile(
        "C1",
        { ...pdf, url_private_download: "https://elsewhere.example/F1" },
        options,
      ),
    ).toBeNull();
    expect(readSlackFile("C1", { ...pdf, mode: "tombstone" }, options)).toBeNull();
  });
  test("an email file's text comes from the file object", () => {
    const email = {
      ...pdf,
      filetype: "email",
      mimetype: "text/html",
      subject: "Hello",
      from: [{ address: "sender at example" }],
      headers: { date: "Sun, 1 Mar 2026" },
      plain_text: " Body text ",
    };
    expect(readSlackFile("C1", email, options)?.source).toEqual({
      kind: "email",
      text: "Subject: Hello\nFrom: sender at example\nDate: Sun, 1 Mar 2026\n\nBody text",
    });
  });
  test("filesPageOf reads the page count", () => {
    expect(filesPageOf({ files: [{ id: "F1" }], paging: { pages: 3 } })).toEqual({
      files: [{ id: "F1" }],
      pages: 3,
    });
    expect(filesPageOf({})).toEqual({ files: [] });
  });
});

describe("renderCanvasBody", () => {
  test("renders headings, lists, links, mentions, tables and rules", () => {
    const html =
      `<div><h1>Plan</h1><p class="line">See <lnk href="https://example.org/x">the doc</lnk>, ` +
      `<b>bold</b> and <i>italic</i>, <control><a>@U1</a></control>.</p><p></p>` +
      `<ul><li class="checked">done</li><li class="unchecked">todo</li><li>plain</li></ul>` +
      `<hr><table><tr><td><p>Name</p></td><td><p>Owner</p></td></tr>` +
      `<tr><td><p>a|b</p></td><td><p>Ben</p></td></tr></table>` +
      `<h2>Notes <img src="x" alt="tada"></h2></div>`;
    expect(renderCanvasBody(html, names)).toBe(
      [
        "# Plan",
        "See the doc (https://example.org/x), **bold** and _italic_, @Ana Example.",
        "- [x] done\n- [ ] todo\n- plain",
        "---",
        "| Name | Owner |\n| --- | --- |\n| a\\|b | Ben |",
        "## Notes :tada:",
      ].join("\n\n"),
    );
  });
  test("text that looks like structure is escaped; real structure is not", () => {
    expect(renderCanvasBody("<p># not a heading</p><p>a ```fence</p>", names)).toBe(
      "\\# not a heading\n\na `​`​`fence",
    );
  });
  test("entities decode with &amp; last", () => {
    expect(renderCanvasBody("<p>&amp;lt;b&amp;gt; &lt;i&gt; &rsquo;</p>", names)).toBe(
      "&lt;b&gt; <i> ’",
    );
  });
  test("an unknown tag and a known tag out of place both throw, by name", () => {
    expect(() => renderCanvasBody("<p><marquee>x</marquee></p>", names)).toThrow(
      CanvasUnknownTagError,
    );
    expect(() => renderCanvasBody("<ul><p>x</p></ul>", names)).toThrow(CanvasMarkupError);
    expect(() => renderCanvasBody("<p>x <!-- never closed</p>", names)).toThrow(CanvasMarkupError);
  });
});
