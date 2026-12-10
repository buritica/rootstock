import { describe, expect, test } from "bun:test";
import { rewriteCeiling } from "./ceiling.ts";
import { embedErrorCode, type RootstockEmbedError } from "./errors.ts";
import type { EmbedEvent } from "./events.ts";
import { sliceFor } from "./fixtures.test-support.ts";

// §13: the ceiling's take and admitter, the oversized refusal, the override.
// Every fixture table has cap 3; "parts" has no override flag.

const slice = sliceFor("app");

function caught(fn: () => unknown): RootstockEmbedError {
  try {
    fn();
  } catch (err) {
    if (embedErrorCode(err) !== undefined) return err as RootstockEmbedError;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("take", () => {
  test("rowless candidates always go; the rest fill the cap in order, then defer", () => {
    const events: EmbedEvent[] = [];
    const c = rewriteCeiling(slice, "vectors");
    expect(c.cap).toBe(3);
    expect(c.overrideFlag).toBe("--allow-mass-reembed");
    const plan = c.take([2, 0, 1, 1, 0, 1], (n) => n, {
      override: false,
      onEvent: (e) => events.push(e),
    });
    // 2 + 1 = 3 fills the cap; the next 1 does not fit, so it and every later
    // candidate holding rows are deferred; the rowless one after it is taken.
    expect(plan).toEqual({
      taken: [2, 0, 1, 0],
      deferred: [1, 1],
      planned: 3,
      wouldDelete: 5,
      engaged: true,
    });
    expect(events).toEqual([
      {
        name: "embed.ceiling_engaged",
        table: "vectors",
        cap: 3,
        wouldDelete: 5,
        planned: 3,
        taken: 4,
        deferred: 2,
      },
    ]);
  });

  test("once full, a later candidate that would fit is still deferred", () => {
    const plan = rewriteCeiling(slice, "vectors").take([2, 2, 1], (n) => n, { override: false });
    expect(plan.taken).toEqual([2]);
    expect(plan.deferred).toEqual([2, 1]);
  });

  test("under the cap nothing is deferred and no event fires", () => {
    const events: EmbedEvent[] = [];
    const plan = rewriteCeiling(slice, "vectors").take([1, 1], (n) => n, {
      override: false,
      onEvent: (e) => events.push(e),
    });
    expect(plan).toEqual({
      taken: [1, 1],
      deferred: [],
      planned: 2,
      wouldDelete: 2,
      engaged: false,
    });
    expect(events).toEqual([]);
  });

  test("a candidate over the cap alone refuses CEILING, naming the flag when there is one", () => {
    const events: EmbedEvent[] = [];
    const err = caught(() =>
      rewriteCeiling(slice, "vectors").take([1, 4], (n) => n, {
        override: false,
        onEvent: (e) => events.push(e),
      }),
    );
    expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_CEILING");
    expect(err).toMatchObject({ table: "vectors", index: 1, storedRows: 4, cap: 3 });
    expect(err.detail).toBe(
      "vectors: candidate 1 alone holds 4 stored rows, over the ceiling of 3, so no run can rewrite it. Nothing was written. Check its rows; if it is genuine, raise the ceiling in a deliberate commit, or pass --allow-mass-reembed.",
    );
    expect(events).toEqual([
      { name: "embed.ceiling_refused", table: "vectors", index: 1, storedRows: 4, cap: 3 },
    ]);
    const noFlag = caught(() =>
      rewriteCeiling(slice, "parts").take([4], (n) => n, { override: false }),
    );
    expect(noFlag.detail).toEndWith("raise the ceiling in a deliberate commit.");
  });

  test("override takes everything and says so once; a table without a flag refuses it", () => {
    const events: EmbedEvent[] = [];
    const plan = rewriteCeiling(slice, "vectors").take([4, 2, 2], (n) => n, {
      override: true,
      onEvent: (e) => events.push(e),
    });
    expect(plan).toEqual({
      taken: [4, 2, 2],
      deferred: [],
      planned: 8,
      wouldDelete: 8,
      engaged: false,
    });
    expect(events).toEqual([
      { name: "embed.ceiling_overridden", table: "vectors", flag: "--allow-mass-reembed" },
    ]);
    const err = caught(() =>
      rewriteCeiling(slice, "parts").take([1], (n) => n, { override: true }),
    );
    expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_INPUT");
    expect(err.detail).toBe(
      "rewriteCeiling.take(parts): opts.override must be false on a table without an override flag — got true",
    );
  });

  test("override, candidates and storedRows are checked", () => {
    const take = rewriteCeiling(slice, "vectors").take as (...a: unknown[]) => unknown;
    const texts: [unknown[], string][] = [
      [
        [[1], (n: number) => n, {}],
        "rewriteCeiling.take(vectors): opts.override must be true or false — got undefined",
      ],
      [
        [1, (n: number) => n, { override: false }],
        'rewriteCeiling.take(vectors): candidates must be an array — got "number"',
      ],
      [
        [[1], 1, { override: false }],
        'rewriteCeiling.take(vectors): storedRows must be a function — got "number"',
      ],
    ];
    for (const [args, text] of texts) {
      const err = caught(() => take(...args));
      expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_INPUT");
      expect(err.detail).toBe(text);
    }
  });

  test("stored rows must be non-negative safe integers", () => {
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) {
      const err = caught(() =>
        rewriteCeiling(slice, "vectors").take([bad], (n) => n, { override: false }),
      );
      expect(err.code).toBe("ERR_ROOTSTOCK_EMBED_INPUT");
      expect(err.detail).toStartWith(
        "rewriteCeiling.take(vectors): storedRows(candidates[0]) must be a non-negative safe integer",
      );
    }
  });
});

describe("admitter", () => {
  test("admits while it fits; after the first no, every later write holding rows is refused", () => {
    const events: EmbedEvent[] = [];
    const a = rewriteCeiling(slice, "vectors").admitter({
      override: false,
      onEvent: (e) => events.push(e),
    });
    expect([a.admit(2), a.admit(0), a.admit(2), a.admit(1), a.admit(0)]).toEqual([
      true,
      true,
      false,
      false,
      true,
    ]);
    expect(a.used()).toBe(2);
    expect(events).toEqual([
      {
        name: "embed.ceiling_engaged",
        table: "vectors",
        cap: 3,
        wouldDelete: 4,
        planned: 2,
        taken: 2,
        deferred: 1,
      },
    ]);
  });

  test("one write over the cap refuses; override admits everything", () => {
    const a = rewriteCeiling(slice, "vectors").admitter({ override: false });
    a.admit(1);
    const err = caught(() => a.admit(5));
    expect(err).toMatchObject({ code: "ERR_ROOTSTOCK_EMBED_CEILING", index: 1, storedRows: 5 });
    const events: EmbedEvent[] = [];
    const o = rewriteCeiling(slice, "vectors").admitter({
      override: true,
      onEvent: (e) => events.push(e),
    });
    expect(events).toEqual([]);
    expect([o.admit(5), o.admit(5)]).toEqual([true, true]);
    expect(o.used()).toBe(10);
    expect(events).toEqual([
      { name: "embed.ceiling_overridden", table: "vectors", flag: "--allow-mass-reembed" },
    ]);
  });

  test("a throwing hook changes nothing", () => {
    const a = rewriteCeiling(slice, "vectors").admitter({
      override: false,
      onEvent: () => {
        throw new Error("hook");
      },
    });
    expect([a.admit(3), a.admit(1)]).toEqual([true, false]);
  });
});
