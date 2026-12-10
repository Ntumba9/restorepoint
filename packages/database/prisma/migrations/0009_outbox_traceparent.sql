-- The trace context of the request that queued this work.
--
-- W3C traceparent, stored whole rather than split into columns: it is one opaque
-- value that travels unchanged from the API header to the queue message
-- attribute to the worker's log lines, and splitting it invites the parts to
-- drift.
--
-- Nullable on purpose. A row written by the scheduler, a sweeper or a recovery
-- path has no inbound request behind it, and inventing a trace id there would
-- make unrelated work look related.
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS traceparent text;

COMMENT ON COLUMN outbox_events.traceparent IS
  'W3C traceparent of the request that created this row, carried to the queue message and the worker log lines.';
