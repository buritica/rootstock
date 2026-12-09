import { expect, test } from "bun:test";

test("db exports exactly the frozen surface", async () => {
  expect(Object.keys(await import("@buritica/rootstock/db")).sort()).toEqual([
    "bunSqlOptions",
    "bunSqlTransactor",
    "clientSlice",
    "connectionLost",
    "drizzleTransactor",
    "pgCode",
    "postgresJsOptions",
    "postgresJsTransactor",
    "quoteIdentifier",
    "withDrizzleTransaction",
  ]);
});
