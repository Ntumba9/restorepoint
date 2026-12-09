/**
 * Migration + RLS verification against an embedded Postgres. This is the
 * Phase 3 exit-criteria check: migrations run clean from an empty database,
 * and cross-organisation reads return zero rows.
 *
 * Run with: npx tsx packages/database/test/rls.integration.ts
 * Not a Jest test: it manages its own Postgres lifecycle and prints a clear
 * pass/fail summary.
 */
import EmbeddedPostgres from 'embedded-postgres';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const PORT = 55499;

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata', { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata',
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
  const superUrl = `postgresql://restorepoint:restorepoint@localhost:${PORT}/postgres`;

  try {
    const admin = new Client({ connectionString: superUrl });
    await admin.connect();

    // 1. Migrations run clean from an empty database.
    for (const file of readdirSync(MIGRATIONS).sort()) {
      const sql = readFileSync(join(MIGRATIONS, file), 'utf8');
      await admin.query(sql);
      check(`migration ${file} applies clean`, true);
    }

    // Application login role that inherits the restricted app role.
    await admin.query("CREATE ROLE app LOGIN PASSWORD 'app'");
    await admin.query('GRANT restorepoint_app TO app');
    await admin.query('GRANT CONNECT ON DATABASE postgres TO app');

    // Two organisations with a database instance each (seeded as superuser).
    const orgA = crypto.randomUUID();
    const orgB = crypto.randomUUID();
    const userA = crypto.randomUUID();
    await admin.query(
      `INSERT INTO organisations (id, name, slug, created_at, updated_at) VALUES
       ($1, 'Org A', 'org-a', now(), now()), ($2, 'Org B', 'org-b', now(), now())`,
      [orgA, orgB],
    );
    await admin.query(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES
       ($1, 'a@example.com', 'User A', 'x', now(), now())`,
      [userA],
    );
    await admin.query(
      `INSERT INTO memberships (organisation_id, user_id, role, created_at) VALUES ($1, $2, 'OWNER', now())`,
      [orgA, userA],
    );
    await admin.query(
      `INSERT INTO database_instances (id, organisation_id, name, host, database_name, username, credential_secret_ref, created_at, updated_at) VALUES
       ($1, $2, 'prod-a', 'db-a.internal', 'app', 'svc', 'secret/a', now(), now()),
       ($3, $4, 'prod-b', 'db-b.internal', 'app', 'svc', 'secret/b', now(), now())`,
      [crypto.randomUUID(), orgA, crypto.randomUUID(), orgB],
    );
    await admin.end();

    // 2. Connect as the application role and set context for Org A.
    const app = new Client({
      connectionString: `postgresql://app:app@localhost:${PORT}/postgres`,
    });
    await app.connect();
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.organisation_id', $1, true)`, [orgA]);
    await app.query(`SELECT set_config('app.user_id', $1, true)`, [userA]);

    const ownRows = await app.query('SELECT count(*)::int AS n FROM database_instances');
    check(
      'org A context sees its own instance',
      ownRows.rows[0].n === 1,
      `rows=${ownRows.rows[0].n}`,
    );

    const orgRows = await app.query('SELECT id FROM organisations');
    check(
      'org A context sees only org A',
      orgRows.rows.length === 1 && orgRows.rows[0].id === orgA,
    );
    await app.query('COMMIT');

    // 3. Same session, Org B context: must not see Org A rows.
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.organisation_id', $1, true)`, [orgB]);
    await app.query(`SELECT set_config('app.user_id', $1, true)`, [crypto.randomUUID()]);
    const crossRows = await app.query(
      "SELECT count(*)::int AS n FROM database_instances WHERE name = 'prod-a'",
    );
    check('org B context cannot see org A instance', crossRows.rows[0].n === 0);
    await app.query('COMMIT');

    // 4. No context at all: everything hidden (fail closed).
    await app.query('BEGIN');
    const unset = await app.query('SELECT count(*)::int AS n FROM database_instances');
    check('unset context sees zero rows', unset.rows[0].n === 0);
    await app.query('ROLLBACK');

    // 5. Audit events: insert allowed for own org, UPDATE denied.
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.organisation_id', $1, true)`, [orgA]);
    const auditInsert = await app
      .query(
        `INSERT INTO audit_events (id, organisation_id, action, created_at) VALUES ($1, $2, 'test.write', now())`,
        [crypto.randomUUID(), orgA],
      )
      .then(() => true)
      .catch(() => false);
    check('app role can insert audit event for its org', auditInsert);
    const auditUpdate = await app
      .query(`UPDATE audit_events SET action = 'tampered' WHERE organisation_id = $1`, [orgA])
      .then(() => true)
      .catch(() => false);
    check('app role cannot UPDATE audit_events', !auditUpdate);
    await app.query('ROLLBACK');

    await app.end();
  } finally {
    await pg.stop();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
