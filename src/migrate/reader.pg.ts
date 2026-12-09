import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { pgCode } from "../db/index.ts";
import {
  openSecond,
  openTestTransactor,
  type TestTransactor,
} from "../db/transactor.pg-support.ts";
import { applyMigrations } from "./applier.ts";
import { rootstockSource } from "./apply.ts";
import { mig, schemaFactory } from "./fixtures.pg-support.ts";
import { migrationsReader } from "./reader.ts";
import { migrateSlice } from "./slice.ts";
import { filenameTracker, type TrackedSource } from "./tracked.ts";

// migrationsReader against a real Postgres, once per transactor kind: the
// read-only transaction, its statement bound, and that neither outlives it.

let main: TestTransactor;
let other: TestTransactor;
const { schema, dropAll } = schemaFactory("rs_r");

function world(): {
  slice: ReturnType<typeof migrateSlice>;
  sources: TrackedSource[];
  tracker: string;
} {
  const slice = migrateSlice({ schema: schema() });
  const f = schema();
  const sources: TrackedSource[] = [
    rootstockSource(slice),
    {
      name: "app",
      tracker: filenameTracker({ schema: f }),
      migrations: [mig("app", "0001_t.sql", "0001_t.sql", `CREATE TABLE "${f}".t (x int)`)],
    },
  ];
  return { slice, sources, tracker: `"${f}".schema_migrations` };
}

beforeAll(() => {
  main = openTestTransactor();
  other = openSecond();
});

afterAll(async () => {
  await dropAll(main.transactor.sql);
  await main.close();
  await other.close();
});

describe("migrationsReader", () => {
  test("behind before the apply, ready after, with and without a transaction", async () => {
    const w = world();
    const plain = migrationsReader(main.transactor, w.slice, w.sources);
    const bounded = migrationsReader(main.transactor, w.slice, w.sources, {
      statementTimeoutMs: 5_000,
    });
    expect((await plain()).behind).toBe(true);
    expect((await bounded()).behind).toBe(true);
    await applyMigrations(main.transactor, w.slice, w.sources, {
      entry: "deploy",
      backup: { skip: "test" },
      fix: "x",
    });
    for (const read of [plain, bounded]) {
      expect(await read()).toMatchObject({ behind: false, tampered: false, red: false });
    }
  });

  test("statementTimeoutMs bounds a read stuck behind a lock, and does not outlive it", async () => {
    const w = world();
    await applyMigrations(main.transactor, w.slice, w.sources, {
      entry: "deploy",
      backup: { skip: "test" },
      fix: "x",
    });
    const read = migrationsReader(main.transactor, w.slice, w.sources, {
      statementTimeoutMs: 200,
    });
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => {
      locked = r;
    });
    const holder = other.transactor.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ${w.tracker} IN ACCESS EXCLUSIVE MODE`);
      locked();
      await held;
    });
    await lockTaken;
    try {
      const err = await read().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(pgCode(err)).toBe("57014");
    } finally {
      release();
      await holder;
    }
    // SET LOCAL and READ ONLY ended with the transaction: the same connection
    // writes and runs unbounded afterwards.
    const [row] = await main.transactor.sql<{ t: string; ro: string }>`
      select current_setting('statement_timeout') as t, current_setting('transaction_read_only') as ro`;
    expect(row?.ro).toBe("off");
    expect(row?.t).not.toBe("200ms");
    expect((await read()).behind).toBe(false);
  });

  test("the transaction is read-only", async () => {
    const w = world();
    let seen: string | undefined;
    const spy = {
      ...main.transactor,
      begin: <T>(fn: Parameters<typeof main.transactor.begin<T>>[0]) =>
        main.transactor.begin<T>(async (tx, native) => {
          const result = await fn(tx, native);
          const [row] = await tx<{
            ro: string;
          }>`select current_setting('transaction_read_only') as ro`;
          seen = row?.ro;
          return result;
        }),
    };
    await migrationsReader(spy, w.slice, w.sources, { statementTimeoutMs: 1_000 })();
    expect(seen).toBe("on");
  });
});
