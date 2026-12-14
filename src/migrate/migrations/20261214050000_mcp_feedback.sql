-- rootstock-migration: additive
-- Feedback a user asked their agent to send through serve's feedback tool
-- (registerFeedbackTool with usage's postgresFeedbackStore). One row per
-- report, written before the tool answers. Linked to the calls it is about
-- through caller, turn and time, and the tool call's own mcp_calls row keeps
-- the report's id (result_ids, extra.feedbackId). Never pruned with the call
-- log. Run with search_path set to the target schema, so nothing here is
-- schema-qualified.
CREATE TABLE mcp_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  caller text NOT NULL,
  on_behalf_of text,
  turn_id text,
  client_ua text,
  feedback text NOT NULL CHECK (length(feedback) > 0),
  agent_context text
);
CREATE INDEX mcp_feedback_caller_created_idx ON mcp_feedback (caller, created_at DESC);
