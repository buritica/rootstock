// rootstock-test: driver-only
import { expect, test } from "bun:test";
import { SQL } from "bun";
import postgres from "postgres";
import { clientSlice, type Transactor } from "../db/index.ts";
import { required, testTransactorKind } from "../db/test-client.pg-support.ts";
import { rootstockSource } from "../migrate/apply.ts";
import { migrationsReader } from "../migrate/reader.ts";
import { migrateSlice } from "../migrate/slice.ts";
import { migrationsProbe, type ProbePoolDriver, probePool } from "./probes.ts";

// probePool on the real driver under test: the probe profile reaches the
// server as startup parameters, a migrations reader runs over the pool's
// transactor, and close ends the client.

const PROBE = {
  max: 1,
  maxCeiling: 1,
  idleTimeoutSeconds: "driver-default",
  maxLifetimeSeconds: "driver-default",
  connectTimeoutSeconds: 10,
  prepare: "driver-default",
  keepAliveSeconds: "driver-default",
  statementTimeoutMs: 4_321,
  readOnly: false,
} as const;

function driver(url: string): ProbePoolDriver {
  return testTransactorKind() === "bun-sql"
    ? { driver: "bun-sql", open: (options) => new SQL(url, options) }
    : {
        driver: "postgres-js",
        open: (options) => postgres(url, { ...options, onnotice: () => {} }),
      };
}

test("opens from the probe profile, reads through its transactor, closes", async () => {
  const url = required("ROOTSTOCK_TEST_DATABASE_URL");
  // A schema no other suite uses and nothing creates: rootstock reads as
  // untracked, so behind, without a write.
  const slice = migrateSlice({ schema: `rs_pp_${crypto.randomUUID().slice(0, 8)}` });
  let transactor: Transactor | undefined;
  const pool = probePool({
    client: clientSlice({ profiles: { probe: PROBE } }),
    connect: driver(url),
    reader: (t) => {
      transactor = t;
      return migrationsProbe(migrationsReader(t, slice, [rootstockSource(slice)]));
    },
  });
  const verdict = await pool.read();
  expect(verdict.ok).toBe(false);
  expect(verdict.behind.length).toBeGreaterThan(0);
  const [row] = await (transactor as Transactor).sql<{ t: string }>`
    select current_setting('statement_timeout') as t`;
  expect(row?.t).toBe("4321ms");
  // close resolves (the client ends). A query on an ended client is the
  // driver's business, and Bun 1.3's drivers hang on one rather than reject.
  await pool.close();
});
