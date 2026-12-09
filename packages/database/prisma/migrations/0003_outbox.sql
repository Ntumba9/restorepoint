-- Transactional outbox for job dispatch.
--
-- A backup request commits its backup_jobs row and its outbox_events row in
-- the same transaction. The dispatcher process publishes unpublished outbox
-- rows to SQS and stamps published_at. A crash between the database commit
-- and the SQS send therefore cannot lose a job, and a crash between the send
-- and the stamp at worst re-publishes, which the idempotency key absorbs.
--
-- The worker role is a trusted system component: it claims and updates jobs
-- across organisations, so its policies are wide. It is a separate role from
-- restorepoint_app so an API compromise does not inherit worker reach.

CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "published_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "outbox_events_organisation_id_fkey" FOREIGN KEY ("organisation_id")
      REFERENCES "organisations" ("id") ON DELETE CASCADE
);

-- The dispatcher's poll: oldest unpublished first.
CREATE INDEX "outbox_events_unpublished_idx" ON "outbox_events" ("created_at")
  WHERE "published_at" IS NULL;

ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON outbox_events
  USING (organisation_id = app_current_organisation_id());

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'restorepoint_worker') THEN
    CREATE ROLE restorepoint_worker NOLOGIN;
  END IF;
END $$;

CREATE POLICY worker_access ON outbox_events
  TO restorepoint_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_access ON backup_jobs
  TO restorepoint_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_access ON backup_artifacts
  TO restorepoint_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_access ON database_instances
  TO restorepoint_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_audit_insert ON audit_events
  FOR INSERT TO restorepoint_worker WITH CHECK (true);
-- Prisma writes use INSERT ... RETURNING, which also needs SELECT.
CREATE POLICY worker_audit_select ON audit_events
  FOR SELECT TO restorepoint_worker USING (true);

GRANT USAGE ON SCHEMA public TO restorepoint_worker;
GRANT SELECT, UPDATE ON backup_jobs TO restorepoint_worker;
GRANT SELECT, INSERT ON backup_artifacts TO restorepoint_worker;
GRANT SELECT, UPDATE ON database_instances TO restorepoint_worker;
GRANT SELECT, INSERT, UPDATE ON outbox_events TO restorepoint_worker;
GRANT SELECT, INSERT ON audit_events TO restorepoint_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON outbox_events TO restorepoint_app;
