-- Renamed in place rather than recreated: the generated drop-and-create would fail on any row
-- still holding the old value, and a step waiting for its user is exactly such a row.
ALTER TYPE "public"."step_state" RENAME VALUE 'paused_needs_reconnect' TO 'awaiting_user';
