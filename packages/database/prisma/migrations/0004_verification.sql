-- Phase 6: verification bookkeeping.
--
-- backup_artifacts and verification_runs already carry organisation-scoped
-- row-level security from 0002 (they inherit isolation through backup_jobs).
-- What Phase 6 adds is the verification worker's access to verification_runs
-- and its ability to move an artifact row when an artifact is quarantined.

ALTER TABLE "backup_jobs" ADD COLUMN IF NOT EXISTS "verification_attempts" INTEGER NOT NULL DEFAULT 0;

-- The verification worker is a trusted system role: it verifies artifacts
-- across every organisation and records a run per check.
CREATE POLICY worker_access ON "verification_runs"
  TO restorepoint_worker USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON "verification_runs" TO restorepoint_worker;
-- Quarantine moves the object and repoints the artifact row at its new key.
GRANT UPDATE ON "backup_artifacts" TO restorepoint_worker;
