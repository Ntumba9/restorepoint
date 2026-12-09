-- Row-level security: organisation isolation and audit append-only.
--
-- Model: the API connects as the application role and sets
--   SELECT set_config('app.organisation_id', '<uuid>', true)
--   SELECT set_config('app.user_id', '<uuid>', true)
-- on every request transaction. Policies read those settings. An unset or
-- empty setting matches nothing, so a bug that forgets to set context fails
-- closed, not open.
--
-- Roles: schema is owned by the migration role (the user that runs the
-- migrations). The application role gets DML only, no DDL, and no
-- UPDATE/DELETE on audit_events (append-only).

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'restorepoint_app') THEN
    CREATE ROLE restorepoint_app NOLOGIN;
  END IF;
END $$;

-- Helper: current organisation context, NULL when unset (matches nothing).
CREATE OR REPLACE FUNCTION app_current_organisation_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.organisation_id', true), '')::uuid
$$;

-- Direct organisation-owned tables.
ALTER TABLE organisations ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON organisations
  USING (id = app_current_organisation_id());

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON memberships
  USING (organisation_id = app_current_organisation_id());

ALTER TABLE database_instances ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON database_instances
  USING (organisation_id = app_current_organisation_id());

ALTER TABLE retention_policies ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON retention_policies
  USING (organisation_id = app_current_organisation_id());

ALTER TABLE backup_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON backup_jobs
  USING (organisation_id = app_current_organisation_id());

ALTER TABLE restore_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON restore_jobs
  USING (organisation_id = app_current_organisation_id());

-- audit_events: platform-scope rows (organisation_id NULL, e.g. failed logins)
-- are invisible to the application role; org rows are visible to their org.
-- INSERT is allowed so the app can write audit rows for its org.
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation_select ON audit_events
  FOR SELECT USING (organisation_id = app_current_organisation_id());
CREATE POLICY org_isolation_insert ON audit_events
  FOR INSERT WITH CHECK (organisation_id = app_current_organisation_id());

-- Child tables inherit isolation through their parent.
ALTER TABLE backup_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON backup_schedules
  USING (EXISTS (
    SELECT 1 FROM database_instances di
    WHERE di.id = database_instance_id
      AND di.organisation_id = app_current_organisation_id()
  ));

ALTER TABLE backup_artifacts ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON backup_artifacts
  USING (EXISTS (
    SELECT 1 FROM backup_jobs bj
    WHERE bj.id = backup_job_id
      AND bj.organisation_id = app_current_organisation_id()
  ));

ALTER TABLE verification_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON verification_runs
  USING (EXISTS (
    SELECT 1 FROM backup_jobs bj
    WHERE bj.id = backup_job_id
      AND bj.organisation_id = app_current_organisation_id()
  ));

-- users holds no organisation data (email + password hash) and must stay
-- globally readable for login. Password hashes are only ever selected by the
-- auth module, never exposed through the API.

-- Application role privileges: DML only, no DDL, audit append-only.
GRANT USAGE ON SCHEMA public TO restorepoint_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  organisations, memberships, users, database_instances, retention_policies,
  backup_schedules, backup_jobs, backup_artifacts, verification_runs,
  restore_jobs
TO restorepoint_app;
GRANT SELECT, INSERT ON audit_events TO restorepoint_app;
