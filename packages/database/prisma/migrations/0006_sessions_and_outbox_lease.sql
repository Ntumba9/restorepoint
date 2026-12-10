-- Phase 10 hardening: sessions, refresh-token families and an outbox lease.
--
-- Why sessions exist: a refresh token was rotated on use but nothing tied the
-- tokens of one sign-in together, so a replayed token was only logged, and
-- there was no way to end a session at all. A session row is the family: every
-- refresh token minted from one sign-in points at it, reuse of a rotated token
-- revokes the session, and logout revokes the session rather than a single
-- token.
--
-- Existing refresh tokens predate sessions. Each one becomes its own session,
-- which is the safe direction: a reuse of one old token revokes that token's
-- session and nothing else.

CREATE TABLE IF NOT EXISTS "sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),
    "revoked_reason" TEXT,
    "user_agent" TEXT,
    "ip_address" TEXT,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "sessions_user_id_idx" ON "sessions"("user_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_user_id_fkey') THEN
    ALTER TABLE "sessions"
      ADD CONSTRAINT "sessions_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "session_id" UUID;
CREATE INDEX IF NOT EXISTS "refresh_tokens_session_id_idx" ON "refresh_tokens"("session_id");

-- Backfill: one session per existing token, then require the column.
DO $$
DECLARE
  token RECORD;
  new_session UUID;
BEGIN
  FOR token IN SELECT "id", "user_id", "created_at" FROM "refresh_tokens" WHERE "session_id" IS NULL
  LOOP
    new_session := gen_random_uuid();
    INSERT INTO "sessions" ("id", "user_id", "created_at", "last_seen_at")
      VALUES (new_session, token."user_id", token."created_at", token."created_at");
    UPDATE "refresh_tokens" SET "session_id" = new_session WHERE "id" = token."id";
  END LOOP;
END $$;

ALTER TABLE "refresh_tokens" ALTER COLUMN "session_id" SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'refresh_tokens_session_id_fkey'
  ) THEN
    ALTER TABLE "refresh_tokens"
      ADD CONSTRAINT "refresh_tokens_session_id_fkey"
      FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Outbox lease. The dispatcher publishes before it stamps, so a crash between
-- the two re-sends a row; a lease stops two dispatchers publishing the same row
-- at the same moment, and lets a row claimed by a dispatcher that died come
-- back without waiting for a manual fix.
ALTER TABLE "outbox_events" ADD COLUMN IF NOT EXISTS "claimed_at" TIMESTAMP(3);
ALTER TABLE "outbox_events" ADD COLUMN IF NOT EXISTS "attempts" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS "outbox_events_claimed_at_idx" ON "outbox_events"("claimed_at");

-- Application role privileges.
--
-- refresh_tokens never had a grant, which nobody noticed because every test
-- connects as the owner. Under the application role, login would fail with
-- permission denied, so it is granted here alongside the new table.
GRANT SELECT, INSERT, UPDATE, DELETE ON "sessions" TO restorepoint_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "refresh_tokens" TO restorepoint_app;
