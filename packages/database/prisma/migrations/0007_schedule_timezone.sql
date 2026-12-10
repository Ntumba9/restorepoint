-- Backup schedules: an explicit time zone, and when the schedule last fired.
--
-- A cron expression names a wall-clock time. Without a zone next to it, "0 2 * * *"
-- means 02:00 UTC, which is 04:00 in Johannesburg and 21:00 the previous day in
-- New York. The column makes the intent explicit and is the zone the scheduler
-- computes next_run_at in.
--
-- last_run_at records the last slot the scheduler acted on. next_run_at stays the
-- source of truth for what is due; last_run_at exists so "did it fire" is a fact
-- rather than an inference from backup_jobs.

ALTER TABLE "backup_schedules" ADD COLUMN IF NOT EXISTS "timezone" TEXT NOT NULL DEFAULT 'UTC';
ALTER TABLE "backup_schedules" ADD COLUMN IF NOT EXISTS "last_run_at" TIMESTAMP(3);

-- The scheduler runs as the worker role, which had no reach into this table at
-- all: it needs to read due schedules and advance next_run_at. It also needs to
-- insert the backup job a due schedule produces.
CREATE POLICY worker_access ON backup_schedules
  TO restorepoint_worker USING (true) WITH CHECK (true);

GRANT SELECT, UPDATE ON backup_schedules TO restorepoint_worker;
GRANT INSERT ON backup_jobs TO restorepoint_worker;
