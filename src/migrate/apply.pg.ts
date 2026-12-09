import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { pgCode, type Sql } from "../db/index.ts";
import {
  openSecond,
  openTestTransactor,
  type TestTransactor,
} from "../db/transactor.pg-support.ts";
import { applyMigrationList, applyRootstockMigrations } from "./apply.ts";
import { ROOTSTOCK_FILES } from "./fixtures.pg-support.ts";
import { parseMigration, type RootstockMigration, rootstockMigrations } from "./migrations.ts";
import { migrateSlice } from "./slice.ts";
import { rootstockMigrationStatus } from "./status.ts";

// The applier against a real Postgres, once per transactor kind. Every case
// works in schemas of its own (`rs_t_<hex>`) and drops them when it is done.

const FILE = "20261020000000_schema_migrations.sql";
const SHIPPED = rootstockMigrations();
const NAMES = ROOTSTOCK_FILES;

function fixture(filename: string, text: string): RootstockMigration {
  return parseMigration(filename, new TextEncoder().encode(text));
}

// Fixtures sort after every shipped file: a rootstock source must be in id
// order (validateSources, #38).
const BROKEN = fixture(
  "20990101000001_broken.sql",
  "-- rootstock-migration: additive\nCREATE TABLE ok_t (x int);\n--> statement-breakpoint\nSELECT 1/0;\n",
);
const EXTRA = fixture(
  "20990101000002_extra.sql",
  "-- rootstock-migration: additive\nCREATE TABLE extra_t (x int);\n",
);
const HEAVY = fixture(
  "20990101000003_heavy.sql",
  "-- rootstock-migration: heavy\nCREATE TABLE heavy_t (x int);\n--> statement-breakpoint\nINSERT INTO heavy_t VALUES (1);\n",
);
const FUTURE = "20991231000000_future.sql";

let main: TestTransactor;
let sql: Sql;
const made: string[] = [];

function schema(): string {
  const s = `rs_t_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  made.push(s);
  return s;
}

async function one<T>(query: string, params?: unknown[]): Promise<T | undefined> {
  return (await sql.unsafe<T>(query, params))[0];
}

async function exists(s: string): Promise<boolean> {
  const row = await one<{ e: boolean }>("select to_regnamespace($1::text) is not null as e", [s]);
  return row?.e === true;
}

async function rowsOf(s: string): Promise<{ filename: string; sha256: string }[]> {
  return sql.unsafe(`select filename, sha256 from "${s}".schema_migrations order by filename`);
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("expected a refusal");
}

beforeAll(() => {
  main = openTestTransactor();
  sql = main.transactor.sql;
});

afterAll(async () => {
  await sql.unsafe("RESET ROLE");
  if (made.length > 0) {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${made.map((s) => `"${s}"`).join(", ")} CASCADE`);
  }
  await main.close();
});

describe("applyRootstockMigrations", () => {
  test("fresh database: creates the schema, applies, status clean", async () => {
    const slice = migrateSlice({ schema: schema() });
    const before = await rootstockMigrationStatus(sql, slice);
    expect(before).toMatchObject({ schemaExists: false, tracked: false, applied: [], red: true });
    expect(before.pending.map((m) => m.filename)).toEqual(NAMES);

    const report = await applyMigrationList(main.transactor, slice, SHIPPED);
    expect(report).toEqual({
      schema: slice.schema,
      schemaCreated: true,
      applied: NAMES,
      alreadyApplied: 0,
      ahead: [],
    });
    expect(await rootstockMigrationStatus(sql, slice)).toEqual({
      schema: slice.schema,
      schemaExists: true,
      tracked: true,
      applied: NAMES,
      pending: [],
      ahead: [],
      tampered: [],
      red: false,
    });
    const row = await one<{ sha256: string; stamped: boolean }>(
      `select sha256, applied_at is not null as stamped from "${slice.schema}".schema_migrations where filename = $1`,
      [FILE],
    );
    expect(row).toEqual({ sha256: SHIPPED[0]?.sha256 ?? "", stamped: true });
  });

  test("re-run applies nothing and writes nothing", async () => {
    const slice = migrateSlice({ schema: schema() });
    await applyMigrationList(main.transactor, slice, SHIPPED);
    const again = await applyMigrationList(main.transactor, slice, SHIPPED);
    expect(again).toEqual({
      schema: slice.schema,
      schemaCreated: false,
      applied: [],
      alreadyApplied: SHIPPED.length,
      ahead: [],
    });
    expect(await rowsOf(slice.schema)).toHaveLength(SHIPPED.length);
  });

  test("parallel-isolation: two schemas on two backends each hold only their own row", async () => {
    const second = openSecond();
    try {
      const a = migrateSlice({ schema: schema() });
      const b = migrateSlice({ schema: schema() });
      const [ra, rb] = await Promise.all([
        applyMigrationList(main.transactor, a, SHIPPED),
        applyMigrationList(second.transactor, b, SHIPPED),
      ]);
      expect(ra.applied).toEqual(NAMES);
      expect(rb.applied).toEqual(NAMES);
      expect((await rowsOf(a.schema)).map((r) => r.filename)).toEqual(NAMES);
      expect((await rowsOf(b.schema)).map((r) => r.filename)).toEqual(NAMES);
      for (const s of [sql, second.transactor.sql]) {
        const [row] = await s<{ seen: boolean }>`
          select to_regclass('schema_migrations') is not null as "seen"`;
        expect(row?.seen).toBe(false);
      }
    } finally {
      await second.close();
    }
  });

  // Each file commits in its own transaction under the migration lock, so two
  // applies may interleave file by file: between them every file applies
  // exactly once, in order, and each finds the rest done.
  test("concurrent-same-schema: two applies serialize per file, and every file applies exactly once", async () => {
    const second = openSecond();
    try {
      let failures = 0;
      for (let i = 0; i < 50; i++) {
        const slice = migrateSlice({ schema: schema() });
        const settled = await Promise.allSettled([
          applyMigrationList(main.transactor, slice, SHIPPED),
          applyMigrationList(second.transactor, slice, SHIPPED),
        ]);
        const reports = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
        const applied = reports.flatMap((r) => r.applied);
        const ok =
          reports.length === 2 &&
          applied.length === NAMES.length &&
          [...applied].sort().join() === [...NAMES].sort().join() &&
          reports.every(
            (r) =>
              r.applied.join() === NAMES.filter((n) => r.applied.includes(n)).join() &&
              r.applied.length + r.alreadyApplied === SHIPPED.length,
          );
        if (!ok) failures++;
      }
      expect(`${failures}/50 iterations failed`).toBe("0/50 iterations failed");
    } finally {
      await second.close();
    }
  }, 60_000);

  test("kill-mid-run-converges: a failing file rolls back alone; the files before it stay applied", async () => {
    const slice = migrateSlice({ schema: schema() });
    const err = await applyMigrationList(main.transactor, slice, [...SHIPPED, BROKEN]).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgCode(err)).toBe("22012");
    expect((await rowsOf(slice.schema)).map((r) => r.filename)).toEqual(NAMES);
    const leaked = await one<{ t: boolean }>(
      `select to_regclass('"${slice.schema}".ok_t') is not null or to_regclass('ok_t') is not null as t`,
    );
    expect(leaked?.t).toBe(false);
    const report = await applyMigrationList(main.transactor, slice, SHIPPED);
    expect(report).toEqual({
      schema: slice.schema,
      schemaCreated: false,
      applied: [],
      alreadyApplied: SHIPPED.length,
      ahead: [],
    });
  });

  test("tampered-refused: a changed sha refuses and writes nothing", async () => {
    const slice = migrateSlice({ schema: schema() });
    await applyMigrationList(main.transactor, slice, SHIPPED);
    const zeros = "0".repeat(64);
    await sql.unsafe(
      `update "${slice.schema}".schema_migrations set sha256 = $1 where filename = $2`,
      [zeros, FILE],
    );
    const message = await refusal(applyMigrationList(main.transactor, slice, [...SHIPPED, EXTRA]));
    expect(message).toBe(
      `applyRootstockMigrations: ${slice.schema}.schema_migrations records ${FILE} with sha256 ${zeros}, but this package ships ${SHIPPED[0]?.sha256} — an applied migration changed after it ran; refusing, and re-running will not fix this`,
    );
    expect(await rowsOf(slice.schema)).toEqual(
      SHIPPED.map((m) => ({
        filename: m.filename,
        sha256: m.filename === FILE ? zeros : m.sha256,
      })),
    );
    const status = await rootstockMigrationStatus(sql, slice);
    expect(status.tampered).toEqual([
      { filename: FILE, recorded: zeros, shipped: SHIPPED[0]?.sha256 ?? "" },
    ]);
    expect(status.red).toBe(true);
    // Since 0.5.0 a slice acceptance of exactly that pair hides it.
    const accepted = migrateSlice({
      schema: slice.schema,
      accepted: [
        {
          source: "rootstock",
          id: FILE,
          recorded: zeros,
          current: SHIPPED[0]?.sha256 ?? "",
          reason: "test",
        },
      ],
    });
    expect(await rootstockMigrationStatus(sql, accepted)).toMatchObject({
      tampered: [],
      red: false,
    });
  });

  test("ahead-refuse: an unshipped applied row always refuses; with a pending file it has diverged", async () => {
    const name = schema();
    const slice = migrateSlice({ schema: name });
    await applyMigrationList(main.transactor, slice, SHIPPED);
    await sql.unsafe(`insert into "${name}".schema_migrations (filename, sha256) values ($1, $2)`, [
      FUTURE,
      "a".repeat(64),
    ]);
    expect(await refusal(applyMigrationList(main.transactor, slice, SHIPPED))).toBe(
      `applyRootstockMigrations: schema "${name}" has applied ${FUTURE}, which this package does not ship — the database is ahead of this rootstock version; upgrade rootstock`,
    );
    expect(await rootstockMigrationStatus(sql, slice)).toMatchObject({
      ahead: [FUTURE],
      pending: [],
      red: true,
    });
    expect(await refusal(applyMigrationList(main.transactor, slice, [...SHIPPED, EXTRA]))).toBe(
      `applyRootstockMigrations: schema "${name}" has applied ${FUTURE}, which this package does not ship, and is missing ${EXTRA.filename} — the database and this package have diverged; refusing`,
    );
    expect(await rowsOf(name)).toHaveLength(SHIPPED.length + 1);
  });

  test("heavy: refused without allowHeavy, applied with it", async () => {
    const slice = migrateSlice({ schema: schema() });
    expect(await refusal(applyMigrationList(main.transactor, slice, [...SHIPPED, HEAVY]))).toBe(
      `applyRootstockMigrations: pending migration(s) marked heavy: ${HEAVY.filename} — apply them deliberately with { allowHeavy: true }, then re-run`,
    );
    // Bootstrap commits the schema before the refusal; no file ran, so no tracker either.
    expect(await exists(slice.schema)).toBe(true);
    const tracker = await one<{ t: boolean }>(
      `select to_regclass('"${slice.schema}".schema_migrations') is not null as t`,
    );
    expect(tracker?.t).toBe(false);
    const report = await applyMigrationList(main.transactor, slice, [...SHIPPED, HEAVY], {
      allowHeavy: true,
    });
    expect(report.applied).toEqual([...NAMES, HEAVY.filename]);
    const row = await one<{ n: number }>(
      `select count(*)::int as n from "${slice.schema}".heavy_t`,
    );
    expect(row?.n).toBe(1);
  });

  describe("privileges", () => {
    beforeAll(async () => {
      for (const role of ["rs_owner", "rs_app"]) {
        const found = await one("select 1 from pg_roles where rolname = $1::text", [role]);
        if (found === undefined) await sql.unsafe(`CREATE ROLE ${role} NOLOGIN`);
      }
      const db = await one<{ name: string }>("select current_database()::text as name");
      // A no-op by default (PUBLIC holds no database CREATE), kept as the precondition.
      await sql.unsafe(`REVOKE CREATE ON DATABASE "${db?.name}" FROM PUBLIC`);
    });

    async function asApp<T>(fn: () => Promise<T>): Promise<T> {
      await sql.unsafe("SET ROLE rs_app");
      try {
        return await fn();
      } finally {
        await sql.unsafe("RESET ROLE");
      }
    }

    test("no database CREATE and no schema: refused with the remedy", async () => {
      const slice = migrateSlice({ schema: schema() });
      const message = await asApp(() =>
        refusal(applyMigrationList(main.transactor, slice, SHIPPED)),
      );
      expect(message).toBe(
        `applyRootstockMigrations: schema "${slice.schema}" does not exist and role "rs_app" cannot create it (no CREATE on this database) — have a superuser or a member of that role run CREATE SCHEMA "${slice.schema}" AUTHORIZATION "rs_app", then re-run`,
      );
    });

    test("pre-created-schema: applies without database CREATE", async () => {
      const slice = migrateSlice({ schema: schema() });
      await sql.unsafe(`CREATE SCHEMA "${slice.schema}" AUTHORIZATION rs_app`);
      const report = await asApp(() => applyMigrationList(main.transactor, slice, SHIPPED));
      expect(report).toMatchObject({ schemaCreated: false, applied: NAMES });
    });

    test("a schema without USAGE or CREATE names what is missing", async () => {
      const slice = migrateSlice({ schema: schema() });
      const s = slice.schema;
      await sql.unsafe(`CREATE SCHEMA "${s}" AUTHORIZATION rs_owner`);
      expect(await asApp(() => refusal(applyMigrationList(main.transactor, slice, SHIPPED)))).toBe(
        `applyRootstockMigrations: role "rs_app" lacks USAGE and CREATE on schema "${s}" — run GRANT USAGE, CREATE ON SCHEMA "${s}" TO "rs_app" as its owner, then re-run`,
      );
      await sql.unsafe(`GRANT USAGE ON SCHEMA "${s}" TO rs_app`);
      expect(await asApp(() => refusal(applyMigrationList(main.transactor, slice, SHIPPED)))).toBe(
        `applyRootstockMigrations: role "rs_app" lacks CREATE on schema "${s}" — run GRANT CREATE ON SCHEMA "${s}" TO "rs_app" as its owner, then re-run`,
      );
      expect(await rootstockMigrationStatus(sql, slice)).toMatchObject({
        schemaExists: true,
        tracked: false,
      });
    });
  });

  test("a public.schema_migrations of another shape is untouched and ignored", async () => {
    // Plain CREATEs: on a database that already has either object this fails
    // instead of adopting it and dropping it afterwards.
    expect(await exists("rootstock")).toBe(false);
    await sql.unsafe(
      "CREATE TABLE public.schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    made.push("rootstock");
    try {
      await sql.unsafe(
        "INSERT INTO public.schema_migrations (filename) VALUES ('0000_init.sql'), ('0001_more.sql')",
      );
      const snapshot = () =>
        sql.unsafe(
          "select filename, applied_at::text as at from public.schema_migrations order by 1",
        );
      const before = await snapshot();
      const slice = migrateSlice({});
      expect(slice.schema).toBe("rootstock");
      expect((await applyRootstockMigrations(main.transactor, slice)).applied).toEqual(NAMES);
      expect(await snapshot()).toEqual(before);
      const status = await rootstockMigrationStatus(sql, slice);
      expect(status).toMatchObject({ applied: NAMES, ahead: [], red: false });
    } finally {
      await sql.unsafe("DROP TABLE public.schema_migrations");
    }
  });

  test("search-path-restored: the same session's search_path is unchanged after commit", async () => {
    const [before] = await sql<{ search_path: string }>`show search_path`;
    const slice = migrateSlice({ schema: schema() });
    expect((await applyMigrationList(main.transactor, slice, SHIPPED)).applied).toEqual(NAMES);
    const [after] = await sql<{ search_path: string }>`show search_path`;
    expect(after).toEqual(before);
  });
});
