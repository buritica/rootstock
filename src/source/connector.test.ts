import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../hash/index.ts";
import {
  bodySha256V1,
  type ConnectorListing,
  decideListing,
  fieldsV1,
  type ListingPolicy,
  opaque,
  outageBreaker,
  type WeightedHeld,
} from "./connector.ts";
import { contentHashOf, type SourceRecord } from "./record.ts";

const held = (...ids: string[]): WeightedHeld[] =>
  ids.map((nativeId) => ({ nativeId, missingSince: null }));
const listing = (
  ids: string[],
  extra: Partial<ConnectorListing<{ externalId: string }>> = {},
): ConnectorListing<{ externalId: string }> => ({
  refs: ids.map((externalId) => ({ externalId })),
  complete: true,
  ...extra,
});
/** A brake that refuses more than `max` planned. */
const policy = (
  max = Number.POSITIVE_INFINITY,
  extra: Partial<ListingPolicy> = {},
): ListingPolicy => ({
  archival: { graceMs: 0, wouldRefuse: ({ planned }) => planned > max },
  ...extra,
});

describe("decideListing: the ordered pipeline", () => {
  test("a complete listing archives what is absent", async () => {
    const d = await decideListing({
      held: held("a", "b", "c"),
      listing: listing(["a", "b"]),
      policy: policy(),
      nowMs: 0,
    });
    expect(d.apply).toEqual({ park: [], unpark: [], archive: ["c"], gone: [] });
    expect(d.refused).toBeUndefined();
    expect([d.planned, d.held]).toEqual([1, 3]);
  });

  test("present counts ids the listing showed but did not load", async () => {
    const d = await decideListing({
      held: held("a", "b"),
      listing: listing(["a"], { present: new Set(["a", "b"]) }),
      policy: policy(),
      nowMs: 0,
    });
    expect(d.apply.archive).toEqual([]);
  });

  test("present adds to the refs' ids, never replaces them", async () => {
    const d = await decideListing({
      held: held("a", "b", "c"),
      listing: listing(["a"], { present: new Set(["b"]) }),
      policy: policy(),
      nowMs: 0,
    });
    expect(d.apply.archive).toEqual(["c"]);
  });

  test("an incomplete listing archives nothing by absence, but evidence still applies", async () => {
    const d = await decideListing({
      held: held("a", "b", "c"),
      listing: listing(["a"], {
        complete: { complete: false, reason: "from a watermark" },
        gone: ["c", "zz"],
      }),
      policy: policy(),
      nowMs: 0,
    });
    expect(d.incomplete).toBe("from a watermark");
    expect(d.apply).toEqual({ park: [], unpark: [], archive: [], gone: ["c"] });
  });

  test("evidence counted in the brake can be refused with it", async () => {
    const d = await decideListing({
      held: held("a", "b", "c"),
      listing: listing(["a", "b", "c"], {
        complete: { complete: false, reason: "x" },
        gone: ["b", "c"],
      }),
      policy: policy(1, { evidence: "brake" }),
      nowMs: 0,
    });
    // b and c are listed too: the listing wins over the evidence.
    expect(d.apply.gone).toEqual([]);
    const e = await decideListing({
      held: held("a", "b", "c"),
      listing: listing(["a"], { complete: { complete: false, reason: "x" }, gone: ["b", "c"] }),
      policy: policy(1, { evidence: "brake" }),
      nowMs: 0,
    });
    expect(e.refused).toEqual({ reason: "brake", planned: 2, held: 3 });
    expect(e.apply.gone).toEqual([]);
  });

  test("an empty listing is refused unless declared; declared empty archives all", async () => {
    const refused = await decideListing({
      held: held("a"),
      listing: listing([]),
      policy: policy(),
      nowMs: 0,
    });
    expect(refused.refused?.reason).toBe("empty");
    const declared = await decideListing({
      held: held("a"),
      listing: listing([], { empty: "declared" }),
      policy: policy(),
      nowMs: 0,
    });
    expect(declared.apply.archive).toEqual(["a"]);
  });

  test("the brake counts weight, and refuses the whole absence pass", async () => {
    const d = await decideListing({
      held: [
        { nativeId: "a", missingSince: null, weight: 10 },
        { nativeId: "b", missingSince: null, weight: 1 },
      ],
      listing: listing(["b"], { gone: [] }),
      policy: policy(5),
      nowMs: 0,
    });
    expect(d.refused).toEqual({ reason: "brake", planned: 10, held: 11 });
    expect(d.apply.archive).toEqual([]);
    expect(d.candidates).toEqual(["a"]);
  });

  test("a brake refusal keeps evidence outside the brake", async () => {
    const d = await decideListing({
      held: held("a", "b", "c", "d"),
      listing: listing(["a"], { gone: ["d"] }),
      policy: policy(1),
      nowMs: 0,
    });
    expect(d.refused?.reason).toBe("brake");
    expect(d.apply.gone).toEqual(["d"]);
  });

  test("an override lets the brake through, marked", async () => {
    const d = await decideListing({
      held: held("a", "b", "c"),
      listing: listing(["a"]),
      policy: policy(1, { override: { flag: "force", given: true } }),
      nowMs: 0,
    });
    expect(d.overridden).toBe(true);
    expect(d.apply.archive).toEqual(["b", "c"]);
  });

  test("confirm runs after the brake, and only gone survives", async () => {
    const asked: string[] = [];
    const confirm = async (id: string) => {
      asked.push(id);
      return id === "b"
        ? ("gone" as const)
        : id === "c"
          ? ("present" as const)
          : ("unknown" as const);
    };
    const d = await decideListing({
      held: held("a", "b", "c", "d"),
      listing: listing(["a"]),
      policy: policy(10, { confirm: true }),
      nowMs: 0,
      confirm,
    });
    expect(d.apply.archive).toEqual(["b"]);
    expect(d.candidates).toEqual(["b", "c", "d"]);
    expect(d.kept).toEqual(["c", "d"]);
    asked.length = 0;
    const braked = await decideListing({
      held: held("a", "b", "c", "d"),
      listing: listing(["a"]),
      policy: policy(1, { confirm: true }),
      nowMs: 0,
      confirm,
    });
    expect(braked.refused?.reason).toBe("brake");
    expect(asked).toEqual([]);
  });

  test("all vanished is refused by default, after confirm; allowed or declared it applies", async () => {
    const gone = async () => "gone" as const;
    const base = { held: held("a", "b"), listing: listing(["z"]), nowMs: 0, confirm: gone };
    const d = await decideListing({ ...base, policy: policy(10, { confirm: true }) });
    expect(d.refused?.reason).toBe("all-vanished");
    expect(d.apply.archive).toEqual([]);
    const allowed = await decideListing({
      ...base,
      policy: policy(10, { confirm: true, allowAllVanished: true }),
    });
    expect(allowed.apply.archive).toEqual(["a", "b"]);
    const viaEvidence = await decideListing({
      held: held("a"),
      listing: listing([], { gone: ["a"], empty: "declared" }),
      policy: policy(),
      nowMs: 0,
    });
    expect(viaEvidence.apply.gone).toEqual(["a"]);
  });

  test("all vanished counts evidence on an incomplete listing too", async () => {
    const base = {
      held: held("a", "b"),
      listing: listing([], { complete: { complete: false, reason: "x" }, gone: ["a", "b"] }),
      nowMs: 0,
    };
    const d = await decideListing({ ...base, policy: policy() });
    expect(d.refused).toEqual({ reason: "all-vanished", planned: 0, held: 2 });
    expect(d.incomplete).toBe("x");
    expect(d.apply).toEqual({ park: [], unpark: [], archive: [], gone: [] });
    const allowed = await decideListing({
      ...base,
      policy: policy(10, { allowAllVanished: true }),
    });
    expect(allowed.refused).toBeUndefined();
    expect(allowed.apply.gone).toEqual(["a", "b"]);
  });

  test("an all-vanished refusal drops absence but keeps evidence that alone leaves some held", async () => {
    const d = await decideListing({
      held: held("a", "b"),
      listing: listing(["z"], { gone: ["b"] }),
      policy: policy(),
      nowMs: 0,
    });
    expect(d.refused?.reason).toBe("all-vanished");
    expect(d.apply).toEqual({ park: [], unpark: [], archive: [], gone: ["b"] });
    const all = await decideListing({
      held: held("a"),
      listing: listing(["z"], { gone: ["a"] }),
      policy: policy(),
      nowMs: 0,
    });
    expect(all.refused?.reason).toBe("all-vanished");
    expect(all.apply.gone).toEqual([]);
  });

  test("confirm does not lift the empty refusal: an undeclared empty listing parks nothing", async () => {
    const p = policy(10, { confirm: true });
    const d = await decideListing({
      held: held("a", "b"),
      listing: listing([]),
      policy: { ...p, archival: { ...p.archival, graceMs: 1_000 } },
      nowMs: 0,
      confirm: async () => "gone" as const,
    });
    expect(d.refused?.reason).toBe("empty");
    expect(d.apply).toEqual({ park: [], unpark: [], archive: [], gone: [] });
  });

  test("a throwing confirm counts as unknown for that id", async () => {
    const d = await decideListing({
      held: held("a", "b", "c"),
      listing: listing(["a"]),
      policy: policy(10, { confirm: true }),
      nowMs: 0,
      confirm: async (id) => {
        if (id === "b") throw new Error("read failed");
        return "gone";
      },
    });
    expect(d.apply.archive).toEqual(["c"]);
    expect(d.kept).toEqual(["b"]);
  });

  test("grace parks first, archives once past it, unparks a returning id", async () => {
    const p = policy(10, {});
    const graced = { ...p, archival: { ...p.archival, graceMs: 1_000 } };
    const d = await decideListing({
      held: [
        { nativeId: "a", missingSince: null },
        { nativeId: "b", missingSince: "1970-01-01T00:00:00.000Z" },
        { nativeId: "c", missingSince: "1970-01-01T00:00:00.000Z" },
        { nativeId: "d", missingSince: null },
      ],
      listing: listing(["c", "d"]),
      policy: graced,
      nowMs: 5_000,
    });
    expect(d.apply).toEqual({ park: ["a"], unpark: ["c"], archive: ["b"], gone: [] });
  });

  test("a bad weight refuses", async () => {
    await expect(
      decideListing({
        held: [{ nativeId: "a", missingSince: null, weight: -1 }],
        listing: listing([]),
        policy: policy(),
        nowMs: 0,
      }),
    ).rejects.toThrow("weight");
  });
});

describe("outageBreaker", () => {
  test("transient and throttled count, ok resets, gone is neutral, the limit trips once", () => {
    const trips: string[] = [];
    const b = outageBreaker({
      limit: 3,
      onTrip: (s) => {
        trips.push(`${s.trippedBy}:${s.externalId}`);
      },
    });
    b.outcome("j", "1", "transient", new Error("e1"));
    b.outcome("j", "2", "ok");
    expect(b.state.streak).toBe(0);
    b.outcome("j", "3", "throttled", new Error("e2"));
    b.outcome("j", "4", "gone", new Error("404"));
    b.outcome("j", "5", "denied");
    expect(b.state.streak).toBe(1);
    b.outcome("j", "6", "transient", new Error("e3"));
    b.outcome("k", "7", "transient", new Error("e4"));
    expect(b.state).toMatchObject({ streak: 3, stopped: true, trippedBy: "k", lastError: "e4" });
    expect(trips).toEqual(["k:7"]);
    b.outcome("k", "8", "ok");
    expect(b.state.streak).toBe(3);
    expect(() => b.before()).toThrow("tripped in k after 3");
    expect(b.state.skipped).toBe(1);
  });

  test("exhausted trips at once; skipError and describe are the app's", () => {
    const b = outageBreaker({
      limit: 10,
      describe: () => "described",
      skipError: (s) => new Error(`app text ${s.streak}`),
    });
    b.before();
    b.outcome("j", "1", "exhausted", new Error("quota"));
    expect(b.state).toMatchObject({ stopped: true, lastError: "described", streak: 1 });
    expect(() => b.before()).toThrow("app text 1");
  });

  test("a throwing describe falls back to the message and still trips", () => {
    const b = outageBreaker({
      limit: 1,
      describe: () => {
        throw new Error("describe broke");
      },
    });
    b.outcome("j", "1", "transient", new Error("fetch failed"));
    expect(b.state).toMatchObject({ stopped: true, trippedBy: "j", lastError: "fetch failed" });
  });

  test("a throwing or rejecting onTrip is ignored; the trip is recorded first", async () => {
    let seen: boolean | undefined;
    const b = outageBreaker({
      limit: 1,
      onTrip: (s) => {
        seen = s.stopped;
        throw new Error("hook broke");
      },
    });
    expect(() => b.outcome("j", "1", "exhausted", new Error("quota"))).not.toThrow();
    expect(seen).toBe(true);
    expect(b.state.stopped).toBe(true);
    const c = outageBreaker({ limit: 1, onTrip: async () => Promise.reject(new Error("async")) });
    expect(() => c.outcome("j", "1", "exhausted", new Error("quota"))).not.toThrow();
    await Bun.sleep(0);
    expect(c.state.stopped).toBe(true);
  });

  test("a bad limit refuses", () => {
    expect(() => outageBreaker({ limit: 0 })).toThrow("limit");
  });
});

describe("hash rules", () => {
  const fields = { title: "T", body: "b", url: null, updatedAt: null, meta: {} };
  const rec = (contentHash: string): SourceRecord => ({ ...fields, nativeId: "x", contentHash });
  test("fieldsV1 and bodySha256V1 verify their own hash only; opaque has no verify", () => {
    expect(fieldsV1.verify?.(rec(contentHashOf(fields)))).toBe(true);
    expect(fieldsV1.verify?.(rec(sha256Hex("b")))).toBe(false);
    expect(bodySha256V1.verify?.(rec(sha256Hex("b")))).toBe(true);
    expect(opaque("lastEditedTime")).toEqual({ name: "opaque:lastEditedTime" });
    expect(() => opaque("")).toThrow();
  });
});
