-- Retention execution: an artifact can be retired without losing its record.
--
-- A pruned artifact is not a forgotten row. The object is deleted from storage,
-- and the row stays with expired_at set and a reason, because the audit trail,
-- the checksum and the size are the evidence that the backup existed and was
-- verified. Deleting the row would delete the history with the bytes.
--
-- expires_at already existed (derived from the retention policy at creation) and
-- is the upper bound: the restore API refuses an artifact past it. Pruning by
-- policy can retire an artifact earlier than that bound, which is what
-- expired_at records.

ALTER TABLE "backup_artifacts" ADD COLUMN IF NOT EXISTS "expired_at" TIMESTAMP(3);
ALTER TABLE "backup_artifacts" ADD COLUMN IF NOT EXISTS "expired_reason" TEXT;

-- The pruner scans for live artifacts per instance and the API filters expired
-- ones out of recovery-point answers.
CREATE INDEX IF NOT EXISTS "backup_artifacts_expired_at_idx" ON "backup_artifacts"("expired_at");

-- The worker role already has SELECT/INSERT/UPDATE on this table (0003, 0004);
-- DELETE is deliberately not granted: retention retires rows, it never removes
-- them.
