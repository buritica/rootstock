import { describe, expect, test } from "bun:test";
import type { TxSql } from "../db/index.ts";
import type { GraphSpec } from "../graph/schema.ts";
import { type PushDoor, receivePush } from "./index.ts";
import { defaultLoadVerdict } from "./ingest.ts";
import { contentHashOf } from "./record.ts";

// ingestRefs' default load verdict copies receivePush's classification
// (index.ts's RETRY and PUSH_WIDE, not exported): both must read a sample of
// failures alike. receivePush's `fatal` (it rethrows) is ingestRefs' `retry`.

const RECORD = { id: "a", updatedAt: "2026-01-01T00:00:00.000Z", body: "x" };
const DOOR = {
  spec: { schema: "s" } as GraphSpec,
  surface: "mem",
  maxRecords: 10,
  maxIdChars: 100,
  maxBodyChars: 100,
} as unknown as PushDoor;

/** receivePush's answer for a record whose write throws `err`. */
async function pushVerdict(err: unknown): Promise<"retry" | "error" | "fatal"> {
  const tx = {
    unsafe: async () => [],
    savepoint: async () => {
      throw err;
    },
  } as unknown as TxSql;
  try {
    const { results } = await receivePush((fn) => fn(tx), DOOR, [
      { ...RECORD, contentHash: contentHashOf(RECORD) },
    ]);
    return results[0]?.status as "retry" | "error";
  } catch {
    return "fatal";
  }
}

const coded = (code: string) => Object.assign(new Error("db"), { code });

describe("defaultLoadVerdict", () => {
  const samples = [
    "40001",
    "40P01",
    "55P03",
    "55006",
    "53100",
    "53200",
    "53300",
    "57014",
    "58030",
    "25P02",
    "42P01",
    "42501",
    "3F000",
    "28000",
    "0A000",
    "08006",
    "57P01",
    "23505",
    "22001",
    "P0001",
    "ECONNRESET",
  ];
  for (const code of samples) {
    test(`classifies ${code} as receivePush does`, async () => {
      const push = await pushVerdict(coded(code));
      const ingest = defaultLoadVerdict(coded(code)).status;
      expect(ingest).toBe(push === "fatal" ? "retry" : push);
    });
  }

  test("a quota error is retry, only when isQuota says so", () => {
    expect(defaultLoadVerdict(new Error("q"), () => true)).toEqual({
      status: "retry",
      reason: "quota",
    });
    expect(defaultLoadVerdict(new Error("q"))).toEqual({ status: "error", reason: "load failed" });
  });
});
