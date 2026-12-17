import { describe, expect, test } from "bun:test";
import { resolveCandidates } from "./resolve.ts";

const none = new Set<string>();

describe("resolveCandidates", () => {
  test("a known pending set narrows both lists to ids that can have a row", () => {
    const c = resolveCandidates({
      written: ["a", "b"],
      unchanged: ["c", "d"],
      quarantinedHere: none,
      quarantinedThisRun: none,
      pending: new Set(["a", "d"]),
    });
    expect([...c.writtenIds]).toEqual(["a"]);
    expect(c.candidates).toEqual(["a", "d"]);
  });

  test("an unknown pending set (null) asks about every id", () => {
    const c = resolveCandidates({
      written: ["a"],
      unchanged: ["b"],
      quarantinedHere: none,
      quarantinedThisRun: none,
      pending: null,
    });
    expect(c.candidates).toEqual(["a", "b"]);
  });

  test("an id quarantined earlier in the run resolves only by a write", () => {
    const c = resolveCandidates({
      written: ["a"],
      unchanged: ["b"],
      quarantinedHere: none,
      quarantinedThisRun: new Set(["a", "b"]),
      pending: new Set<string>(),
    });
    expect(c.candidates).toEqual(["a"]);
  });

  test("an id quarantined in this batch never resolves here", () => {
    const c = resolveCandidates({
      written: ["a"],
      unchanged: ["b"],
      quarantinedHere: new Set(["a", "b"]),
      quarantinedThisRun: none,
      pending: null,
    });
    expect(c.candidates).toEqual([]);
  });
});
