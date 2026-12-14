// rootstock's feedback store: one row per report in `mcp_feedback`
// (migration 20261214050000_mcp_feedback.sql), written before the feedback
// tool answers. Rows are never pruned with the call log; delete a report with
// `DELETE FROM <schema>.mcp_feedback WHERE id = $1` (or by caller).

import type { Sql } from "../db/index.ts";
import { quoteTable } from "../internal/slice.ts";
import type { FeedbackInput, FeedbackStore } from "../serve/types.ts";

export interface PostgresFeedbackStoreOptions {
  /** The tagged-template subset postgres.js and `Bun.SQL` share. */
  readonly sql: Sql;
  /** Default `{ schema: "rootstock", name: "mcp_feedback" }`. */
  readonly table?: { readonly schema: string; readonly name: string };
}

export function postgresFeedbackStore(o: PostgresFeedbackStoreOptions): FeedbackStore {
  const table = quoteTable(o.table ?? { schema: "rootstock", name: "mcp_feedback" });
  const statement = `insert into ${table} (caller, on_behalf_of, turn_id, client_ua, feedback, agent_context) values ($1, $2, $3, $4, $5, $6) returning id::text as id`;
  return {
    async record(input: FeedbackInput) {
      const [row] = await o.sql.unsafe<{ id: string }>(statement, [
        input.caller,
        input.onBehalfOf,
        input.turnId,
        input.clientUa,
        input.feedback,
        input.agentContext,
      ]);
      if (row === undefined) throw new Error("mcp_feedback insert returned no row");
      return { id: row.id };
    },
  };
}
