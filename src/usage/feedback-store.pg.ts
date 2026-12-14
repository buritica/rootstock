import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Sql } from "../db/index.ts";
import { openTestClient, type TestClient } from "../db/test-client.pg-support.ts";
import { openTestTransactor, type TestTransactor } from "../db/transactor.pg-support.ts";
import { applyRootstockMigrations } from "../migrate/apply.ts";
import { schemaFactory } from "../migrate/fixtures.pg-support.ts";
import { migrateSlice } from "../migrate/slice.ts";
import { postgresFeedbackStore } from "./feedback-store.ts";

// The feedback store against a real server, on the raw driver client a
// consumer passes: the row lands as given and the id comes back.

let main: TestTransactor;
let raw: TestClient;
let sql: Sql;
const { schema, dropAll } = schemaFactory("rs_fb");

beforeAll(() => {
  main = openTestTransactor();
  raw = openTestClient();
  sql = (raw.kind === "drizzle" ? raw.client.$client : raw.client) as unknown as Sql;
});

afterAll(async () => {
  await dropAll(main.transactor.sql);
  await raw.close();
  await main.close();
});

describe("postgresFeedbackStore", () => {
  test("stores one row per report and returns its id; an empty report is refused by the table", async () => {
    const s = schema();
    await applyRootstockMigrations(main.transactor, migrateSlice({ schema: s }));
    const store = postgresFeedbackStore({ sql, table: { schema: s, name: "mcp_feedback" } });
    const { id } = await store.record({
      caller: "agent",
      onBehalfOf: "user:a",
      turnId: "t1",
      clientUa: "ua",
      feedback: "the date is wrong",
      agentContext: null,
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const rows = await sql.unsafe<{ caller: string; feedback: string; agent_context: null }>(
      `select caller, feedback, agent_context from "${s}".mcp_feedback where id = $1`,
      [id],
    );
    expect(rows).toEqual([{ caller: "agent", feedback: "the date is wrong", agent_context: null }]);
    await expect(
      store.record({
        caller: "agent",
        onBehalfOf: null,
        turnId: null,
        clientUa: null,
        feedback: "",
        agentContext: null,
      }),
    ).rejects.toThrow();
  });
});
