import { expect, test } from "bun:test";

test("usage exports exactly its surface", async () => {
  expect(Object.keys(await import("@buritica/rootstock/usage")).sort()).toEqual([
    "CALL_ERROR_CLASSES",
    "ERROR_EVENTS",
    "RETENTION_SLACK_DAYS",
    "RootstockUsageError",
    "callLogRetentionStatus",
    "createSpendCeiling",
    "errorClassOf",
    "eventSeverity",
    "postgresCallLog",
    "postgresFeedbackStore",
    "postgresSpendStore",
    "prometheusToolMetrics",
    "renderCallLogMetrics",
    "usageErrorCode",
    "usageSlice",
    "usageWiring",
  ]);
});
