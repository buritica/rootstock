import { describe, expect, test } from "bun:test";
import { type ArchivalPolicy, contentHashOf, decideArchival, type HeldRef } from "./index.ts";

const never: ArchivalPolicy = { graceMs: 0, wouldRefuse: () => false };
const held = (ids: string[], missingSince: string | null = null): HeldRef[] =>
  ids.map((nativeId) => ({ nativeId, missingSince }));
const at = (o: Partial<Parameters<typeof decideArchival>[2]> = {}) => ({
  complete: true,
  declaredEmpty: false,
  nowMs: Date.parse("2026-03-10T00:00:00.000Z"),
  policy: never,
  ...o,
});

describe("decideArchival", () => {
  test("an incomplete listing refuses, whatever it would archive", () => {
    expect(decideArchival(held(["a", "b"]), new Set(["a"]), at({ complete: false }))).toEqual({
      kind: "refused",
      reason: "incomplete",
      planned: 1,
      held: 2,
    });
  });

  test("an empty listing refuses unless declared empty", () => {
    expect(decideArchival(held(["a"]), new Set(), at())).toMatchObject({ reason: "empty" });
    expect(decideArchival(held(["a"]), new Set(), at({ declaredEmpty: true }))).toEqual({
      kind: "apply",
      park: [],
      unpark: [],
      archive: ["a"],
    });
    expect(decideArchival([], new Set(), at())).toEqual({
      kind: "apply",
      park: [],
      unpark: [],
      archive: [],
    });
  });

  test("with a grace: park first, keep inside it, archive past it, unpark when listed again", () => {
    const grace = at({ policy: { graceMs: 86_400_000, wouldRefuse: () => false } });
    expect(decideArchival(held(["a"]), new Set(["b"]), grace)).toMatchObject({ park: ["a"] });
    expect(decideArchival(held(["a"], "2026-03-09T12:00:00.000Z"), new Set(["b"]), grace)).toEqual({
      kind: "apply",
      park: [],
      unpark: [],
      archive: [],
    });
    expect(
      decideArchival(held(["a"], "2026-03-08T00:00:00.000Z"), new Set(["b"]), grace),
    ).toMatchObject({ archive: ["a"] });
    expect(
      decideArchival(held(["a"], "2026-03-08T00:00:00.000Z"), new Set(["a"]), grace),
    ).toMatchObject({ unpark: ["a"], archive: [] });
  });

  test("no grace archives at once, even a parked ref", () => {
    expect(
      decideArchival(held(["a"], "2026-03-09T23:59:00.000Z"), new Set(["b"]), at()),
    ).toMatchObject({ archive: ["a"] });
  });

  test("the brake refuses the whole pass and is asked only when something would archive", () => {
    let asked = 0;
    const brake = at({
      policy: {
        graceMs: 0,
        wouldRefuse: ({ planned }) => {
          asked++;
          return planned > 1;
        },
      },
    });
    expect(decideArchival(held(["a", "b", "c"]), new Set(["c"]), brake)).toEqual({
      kind: "refused",
      reason: "brake",
      planned: 2,
      held: 3,
    });
    expect(decideArchival(held(["a"]), new Set(["a"]), brake)).toMatchObject({ kind: "apply" });
    expect(asked).toBe(1);
  });

  test("a bad grace or clock throws rather than never archiving", () => {
    const bad = { graceMs: Number.NaN, wouldRefuse: () => false };
    expect(() => decideArchival([], new Set(["a"]), at({ policy: bad }))).toThrow(/graceMs/);
    expect(() => decideArchival([], new Set(["a"]), at({ nowMs: Number.NaN }))).toThrow(/nowMs/);
  });
});

describe("contentHashOf", () => {
  test("covers every field a mapping reads, and key order does not matter", () => {
    const base = { title: "t", body: "b", url: null, meta: { a: 1, b: 2 } };
    expect(contentHashOf(base)).toBe(contentHashOf({ ...base, meta: { b: 2, a: 1 } }));
    expect(contentHashOf(base)).not.toBe(contentHashOf({ ...base, title: "t2" }));
    expect(contentHashOf(base)).not.toBe(contentHashOf({ ...base, meta: { a: 1 } }));
    expect(contentHashOf({ body: "b" })).toBe(
      contentHashOf({ title: null, body: "b", url: null, meta: {} }),
    );
  });
});
