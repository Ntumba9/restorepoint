-- Phase 7: restore engine bookkeeping.
--
-- restore_jobs already exists from 0001 with organisation-scoped RLS from
-- 0002. Phase 7 adds the columns the restore worker needs to lease a job, to
-- record why a restore failed and to name the isolated target it created, plus
-- a child table for post-restore checks (the restore's evidence trail).

ALTER TABLE "restore_jobs" ADD COLUMN IF NOT EXISTS "failure_category" TEXT;
ALTER TABLE "restore_jobs" ADD COLUMN IF NOT EXISTS "target_database" TEXT;
ALTER TABLE "restore_jobs" ADD COLUMN IF NOT EXISTS "attempt" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "restore_jobs" ADD COLUMN IF NOT EXISTS "heartbeat_at" TIMESTAMP(3);
ALTER TABLE "restore_jobs" ADD COLUMN IF NOT EXISTS "self_approved" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "restore_checks" (
    "id" UUID NOT NULL,
    "restore_job_id" UUID NOT NULL,
    "status" "VerificationStatus" NOT NULL DEFAULT 'RUNNING',
    "method" TEXT NOT NULL,
    "report" JSONB,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "restore_checks_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "restore_checks_restore_job_id_idx" ON "restore_checks" ("restore_job_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'restore_checks_restore_job_id_fkey'
  ) THEN
    ALTER TABLE "restore_checks"
      ADD CONSTRAINT "restore_checks_restore_job_id_fkey"
      FOREIGN KEY ("restore_job_id") REFERENCES "restore_jobs" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Child table: isolation is inherited from the parent restore job.
ALTER TABLE restore_checks ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'restore_checks' AND policyname = 'org_isolation'
  ) THEN
    CREATE POLICY org_isolation ON restore_checks
      USING (EXISTS (
        SELECT 1 FROM restore_jobs rj
        WHERE rj.id = restore_job_id
          AND rj.organisation_id = app_current_organisation_id()
      ));
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON restore_checks TO restorepoint_app;

-- The restore worker is a trusted system role, like the backup and
-- verification workers: it claims approved restore jobs across organisations,
-- records checks and writes the restore audit trail.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'restore_jobs' AND policyname = 'worker_access'
  ) THEN
    CREATE POLICY worker_access ON restore_jobs
      TO restorepoint_worker USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'restore_checks' AND policyname = 'worker_access'
  ) THEN
    CREATE POLICY worker_access ON restore_checks
      TO restorepoint_worker USING (true) WITH CHECK (true);
  END IF;
END $$;

GRANT SELECT, UPDATE ON restore_jobs TO restorepoint_worker;
GRANT SELECT, INSERT, UPDATE ON restore_checks TO restorepoint_worker;
