/**
 * Migration 0006 against a database that already holds data.
 *
 * The other suites apply every migration to an empty database, which proves the
 * SQL is valid and proves nothing about the backfill. A real deployment upgrades
 * a database that already has refresh tokens in it, so this suite replays that:
 * 0001-0005 first, then rows, then 0006, then the constraints and the backfill
 * are checked against those rows.
 *
 * Run with: npx tsx packages/database/test/migration-0006.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const PORT = 55498;
const DATA_DIR = '/tmp/rp-pgdata-m6';

async function main(): Promise<void> {
  rmSync(DATA_DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: 'restorepoint',
    password: 'restorepoint',
    port: PORT,
  });

  let failures = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };

  await pg.initialise();
  await pg.start();
  const url = `postgresql://restorepoint:restorepoint@localhost:${PORT}/postgres`;
  const admin = new Client({ connectionString: url });

  try {
    await admin.connect();

    const files = readdirSync(MIGRATIONS).sort();
    const before = files.filter((f) => f < '0006');
    const migration = files.find((f) => f.startsWith('0006'));
    check('0001-0005 are present', before.length === 5, before.join(','));
    check('0006 is present', typeof migration === 'string', String(migration));
    if (typeof migration !== 'string') throw new Error('0006 missing');

    for (const file of before) {
      await admin.query(readFileSync(join(MIGRATIONS, file), 'utf8'));
    }
    check('0001-0005 apply clean', true);

    // Data that predates the session concept: one organisation, one user, two
    // refresh tokens (one already revoked), one queued outbox row.
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const tokenLive = crypto.randomUUID();
    const tokenRevoked = crypto.randomUUID();
    const outboxId = crypto.randomUUID();
    await admin.query(
      `INSERT INTO organisations (id, name, slug, created_at, updated_at)
       VALUES ($1, 'Backfill Org', 'backfill-org', now(), now())`,
      [orgId],
    );
    await admin.query(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
       VALUES ($1, 'backfill@example.com', 'Backfill', 'not-a-real-hash', now() - interval '2 days', now())`,
      [userId],
    );
    await admin.query(
      `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at)
       VALUES ($1, $3, 'hash-live', now() + interval '20 days', now() - interval '2 days'),
              ($2, $3, 'hash-revoked', now() + interval '20 days', now() - interval '2 days')`,
      [tokenLive, tokenRevoked, userId],
    );
    await admin.query(
      `INSERT INTO outbox_events (id, organisation_id, event_type, payload)
       VALUES ($1, $2, 'BACKUP_REQUESTED', '{"backupJobId":"00000000-0000-0000-0000-000000000000"}')`,
      [outboxId, orgId],
    );
    check('rows exist before the migration runs', true);

    // The migration itself.
    const sql = readFileSync(join(MIGRATIONS, migration), 'utf8');
    let applied = true;
    try {
      await admin.query(sql);
    } catch (error) {
      applied = false;
      console.log(String(error));
    }
    check('0006 applies to a populated database', applied);

    const sessions = await admin.query(
      'SELECT id, user_id, created_at FROM sessions ORDER BY created_at',
    );
    check('one session per pre-existing token', sessions.rowCount === 2, `n=${sessions.rowCount}`);
    check(
      'every backfilled session belongs to the token owner',
      sessions.rows.every((row: { user_id: string }) => row.user_id === userId),
    );
    const tokens = await admin.query('SELECT id, session_id FROM refresh_tokens ORDER BY id');
    check(
      'every pre-existing token has a session id',
      tokens.rows.every((row: { session_id: string | null }) => row.session_id !== null),
    );
    check(
      'each token got its own session, not a shared one',
      new Set(tokens.rows.map((row: { session_id: string }) => row.session_id)).size === 2,
    );
    check(
      'the session keeps the token creation time',
      sessions.rows.every(
        (row: { created_at: Date }) =>
          row.created_at.toISOString() === sessions.rows[0].created_at.toISOString(),
      ),
    );

    // The column is now required.
    let nullSessionRejected = false;
    try {
      await admin.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at)
         VALUES (gen_random_uuid(), $1, 'hash-null-session', now() + interval '1 day')`,
        [userId],
      );
    } catch {
      nullSessionRejected = true;
    }
    check('refresh_tokens.session_id is NOT NULL', nullSessionRejected);

    // And the foreign key is real.
    let badSessionRejected = false;
    try {
      await admin.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, session_id)
         VALUES (gen_random_uuid(), $1, 'hash-bad-session', now() + interval '1 day', gen_random_uuid())`,
        [userId],
      );
    } catch {
      badSessionRejected = true;
    }
    check('refresh_tokens.session_id references sessions', badSessionRejected);

    // Outbox lease columns, and the row that existed before them.
    const outbox = await admin.query(
      'SELECT claimed_at, attempts FROM outbox_events WHERE id = $1',
      [outboxId],
    );
    check(
      'pre-existing outbox rows start unclaimed with zero attempts',
      outbox.rows[0]?.claimed_at === null && outbox.rows[0]?.attempts === 0,
      JSON.stringify(outbox.rows[0] ?? null),
    );

    // Privileges: the app role must be able to use the tables it now needs.
    const grants = await admin.query(
      `SELECT has_table_privilege('restorepoint_app', 'refresh_tokens', 'SELECT,INSERT,UPDATE,DELETE') AS tokens,
              has_table_privilege('restorepoint_app', 'sessions', 'SELECT,INSERT,UPDATE,DELETE') AS sessions`,
    );
    check(
      'the app role can read and write refresh_tokens and sessions',
      grants.rows[0]?.tokens === true && grants.rows[0]?.sessions === true,
      JSON.stringify(grants.rows[0] ?? null),
    );

    // Re-running the migration must be a no-op, because a deploy that retries
    // should not fail and should not create a second session per token.
    let reapplied = true;
    try {
      await admin.query(sql);
    } catch (error) {
      reapplied = false;
      console.log(String(error));
    }
    const after = await admin.query('SELECT count(*)::int AS n FROM sessions');
    check('0006 can be re-run without error', reapplied);
    check(
      're-running 0006 creates no extra sessions',
      after.rows[0]?.n === 2,
      String(after.rows[0]?.n),
    );

    // Deleting a session takes its tokens with it.
    await admin.query('DELETE FROM sessions WHERE id = $1', [sessions.rows[0].id]);
    const remaining = await admin.query('SELECT count(*)::int AS n FROM refresh_tokens');
    check(
      'deleting a session deletes its tokens',
      remaining.rows[0]?.n === 1,
      String(remaining.rows[0]?.n),
    );
  } finally {
    await admin.end().catch(() => undefined);
    await pg.stop();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
