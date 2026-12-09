import { describe, expect, test } from "bun:test";
import type { Transactor } from "../db/index.ts";
import { rootstockSource } from "./apply.ts";
import { migrationsReader } from "./reader.ts";
import { migrateSlice } from "./slice.ts";

// The reader over a fake transactor whose root and transaction handles record
// every statement and answer the tracker's catalog read as "no tracker table",
// so every read is a fresh database: behind on rootstock's own files, ready
// on a source with no files. Real databases: reader.pg.ts.

const slice = migrateSlice({});
const sources = [rootstockSource(slice)];
const empty = [{ ...rootstockSource(slice), migrations: [] }];
const NO_TRACKER = {
  schemaExists: false,
  relkind: null,
  hashType: null,
  keyType: null,
  idType: null,
};

function fakeTransactor() {
  const log: string[] = [];
  const handle = (where: string) =>
    Object.assign(
      async (strings: TemplateStringsArray) => {
        log.push(`${where}: ${strings.join("?").trim().split(/\s+/).slice(0, 2).join(" ")}`);
        return [NO_TRACKER];
      },
      {
        unsafe: async (text: string) => {
          log.push(`${where}: ${text}`);
          return [];
        },
      },
    );
  let begins = 0;
  const transactor = {
    id: "postgres-js",
    sql: handle("root"),
    begin: async <T>(fn: (tx: never, native: never) => Promise<T>) => {
      begins++;
      return fn(handle("tx") as never, undefined as never);
    },
  } as unknown as Transactor;
  return { transactor, log, begins: () => begins };
}

describe("migrationsReader", () => {
  test("default: autocommit reads on the root sql, no transaction, nothing cached", async () => {
    const t = fakeTransactor();
    const read = migrationsReader(t.transactor, slice, sources);
    const status = await read();
    expect(status.behind).toBe(true);
    expect(t.begins()).toBe(0);
    expect(t.log.length).toBeGreaterThan(0);
    expect(t.log.every((l) => l.startsWith("root: "))).toBe(true);
    const n = t.log.length;
    await read();
    expect(t.log.length).toBe(2 * n);
  });

  test("statementTimeoutMs: one read-only transaction that sets the timeout first", async () => {
    const t = fakeTransactor();
    await migrationsReader(t.transactor, slice, sources, { statementTimeoutMs: 2_500 })();
    expect(t.begins()).toBe(1);
    expect(t.log.slice(0, 2)).toEqual([
      "tx: SET TRANSACTION READ ONLY",
      "tx: SET LOCAL statement_timeout = 2500",
    ]);
    expect(t.log.every((l) => l.startsWith("tx: "))).toBe(true);
  });

  test("okTtlMs reuses a ready status inside the ttl, never a not-ready one", async () => {
    let now = 0;
    const clock = { monotonic: () => now };
    const behind = fakeTransactor();
    const readBehind = migrationsReader(behind.transactor, slice, sources, { okTtlMs: 10, clock });
    await readBehind();
    const n = behind.log.length;
    await readBehind();
    expect(behind.log.length).toBe(2 * n);

    // A source with no files is ready: nothing pending.
    const ready = fakeTransactor();
    const read = migrationsReader(ready.transactor, slice, empty, { okTtlMs: 10, clock });
    const first = await read();
    expect(first.behind).toBe(false);
    const m = ready.log.length;
    now = 9;
    expect(await read()).toBe(first);
    expect(ready.log.length).toBe(m);
    now = 10;
    await read();
    expect(ready.log.length).toBe(2 * m);
  });

  test("a failed read is not cached", async () => {
    let fail = true;
    const transactor = {
      sql: Object.assign(
        async () => {
          if (fail) throw new Error("down");
          return [NO_TRACKER];
        },
        { unsafe: async () => [] },
      ),
    } as unknown as Transactor;
    const read = migrationsReader(transactor, slice, empty, {
      okTtlMs: 1_000,
      clock: { monotonic: () => 0 },
    });
    await expect(read()).rejects.toThrow("down");
    fail = false;
    await expect(read()).resolves.toMatchObject({ behind: false });
  });

  test.each([
    [{ statementTimeoutMs: 0 }, "statementTimeoutMs must be an integer > 0 — got 0"],
    [{ statementTimeoutMs: 1.5 }, "statementTimeoutMs must be an integer > 0 — got 1.5"],
    [{ okTtlMs: -1 }, "okTtlMs must be a finite number >= 0 — got -1"],
    [{ okTtlMs: Number.POSITIVE_INFINITY }, "okTtlMs must be a finite number >= 0 — got Infinity"],
    [{ okTtlMs: 1 }, "okTtlMs needs a clock"],
  ])("refuses %p", (opts, message) => {
    const t = fakeTransactor();
    expect(() => migrationsReader(t.transactor, slice, sources, opts)).toThrow(message);
    try {
      migrationsReader(t.transactor, slice, sources, opts);
    } catch (err) {
      expect((err as { code?: string }).code).toBe("ERR_ROOTSTOCK_MIG_SRC");
    }
  });
});
