/**
 * Database instance registration + backup request integration check against
 * a real API instance backed by embedded Postgres, with a real second
 * Postgres standing in as the customer's database.
 *
 * Covers: registration with a live connection check, unreachable-source
 * registration marked UNREACHABLE, credential handling (password never
 * persisted or returned), duplicate-name rejection, backup intent with
 * idempotency, the one-active-job rule, RBAC (VIEWER cannot register or
 * trigger), and cross-organisation isolation.
 *
 * Run with: npx tsx apps/api/test/instances.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const ROOT = join(__dirname, '..', '..', '..');
const PLATFORM_PORT = 55501;
const SOURCE_PORT = 55502;
const API_PORT = 3998;

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-inst-platform', { recursive: true, force: true });
  rmSync('/tmp/rp-pgdata-inst-source', { recursive: true, force: true });
  const platformPg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-inst-platform',
    user: 'restorepoint',
    password: 'itest-fake-platform-password',
    port: PLATFORM_PORT,
  });
  const sourcePg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-inst-source',
    user: 'sourceadmin',
    password: 'itest-fake-source-password',
    port: SOURCE_PORT,
  });
  await platformPg.initialise();
  await platformPg.start();
  await sourcePg.initialise();
  await sourcePg.start();

  const platformAuth = { user: 'restorepoint', password: 'itest-fake-platform-password' };
  const databaseUrl = `postgresql://${platformAuth.user}:${platformAuth.password}@localhost:${PLATFORM_PORT}/postgres`;
  const admin = new Client({
    host: 'localhost',
    port: PLATFORM_PORT,
    database: 'postgres',
    user: platformAuth.user,
    password: platformAuth.password,
  });
  await admin.connect();
  const migrationsDir = join(ROOT, 'packages/database/prisma/migrations');
  for (const file of readdirSync(migrationsDir).sort()) {
    await admin.query(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = 'integration-test-secret-integration-test-secret';
  process.env.API_PORT = String(API_PORT);
  process.env.AWS_DRIVER = 'fake';
  // The registered instances in this suite are on localhost.
  process.env.ALLOW_PRIVATE_DATABASE_HOSTS = 'true';
  const { spawn } = await import('node:child_process');
  const api = spawn('node', [join(ROOT, 'apps/api/dist/main.js')], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let apiLog = '';
  api.stderr?.on('data', (chunk: Buffer) => (apiLog += chunk.toString()));
  api.stdout?.on('data', (chunk: Buffer) => (apiLog += chunk.toString()));

  let failures = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };

  const base = `http://localhost:${API_PORT}/v1`;
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return {
      status: res.status,
      body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
    };
  };

  try {
    // Wait for boot.
    let up = false;
    for (let i = 0; i < 60; i += 1) {
      const res = await fetch(`${base}/health`).catch(() => null);
      if (res?.ok) {
        up = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!up) throw new Error(`API did not boot: ${apiLog.slice(-1000)}`);

    const register = await call('POST', '/auth/register', {
      email: 'owner@test.dev',
      name: 'Owner',
      password: 'itest-owner-password',
      organisationName: 'Test Org',
    });
    const token = register.body.accessToken as string;
    const orgRow = await admin.query("SELECT id FROM organisations WHERE slug = 'test-org'");
    const orgId = orgRow.rows[0].id as string;
    const auth = { authorization: `Bearer ${token}`, 'x-organisation-id': orgId };

    // Second user, made a VIEWER of the first organisation directly in SQL.
    const register2 = await call('POST', '/auth/register', {
      email: 'viewer@test.dev',
      name: 'Viewer',
      password: 'itest-viewer-password',
      organisationName: 'Other Org',
    });
    const viewerToken = register2.body.accessToken as string;
    const viewerUserRow = await admin.query("SELECT id FROM users WHERE email = 'viewer@test.dev'");
    const viewerUserId = viewerUserRow.rows[0].id as string;
    const viewerOrgRow = await admin.query("SELECT id FROM organisations WHERE slug = 'other-org'");
    const viewerOrgId = viewerOrgRow.rows[0].id as string;
    await admin.query(
      `INSERT INTO memberships (user_id, organisation_id, role) VALUES ($1, $2, 'VIEWER')`,
      [viewerUserId, orgId],
    );
    const viewerAuth = { authorization: `Bearer ${viewerToken}`, 'x-organisation-id': orgId };

    // --- Registration with a live connection check ---------------------------
    const instanceBody = {
      name: 'appdb',
      host: 'localhost',
      port: SOURCE_PORT,
      databaseName: 'postgres',
      username: 'sourceadmin',
      password: 'itest-fake-source-password',
      sslMode: 'disable',
      environmentTag: 'production',
    };
    const created = await call('POST', '/database-instances', instanceBody, auth);
    check(
      'instance registered',
      created.status === 201,
      JSON.stringify(created.body).slice(0, 200),
    );
    check(
      'connection check ran and passed',
      created.body.status === 'ACTIVE',
      String(created.body.status),
    );
    const instanceId = created.body.id as string;
    check(
      'password never appears in response',
      !JSON.stringify(created.body).includes('itest-fake-source-password'),
    );

    // Password is not in the platform database; only a secret reference is.
    const raw = await admin.query(
      `SELECT credential_secret_ref FROM database_instances WHERE id = $1`,
      [instanceId],
    );
    const storedRow = await admin.query(
      `SELECT count(*) AS n FROM database_instances WHERE credential_secret_ref LIKE '%itest-fake-source-password%'`,
    );
    check('platform db stores a secret reference, not the password', storedRow.rows[0].n === '0');
    check('credential reference recorded', typeof raw.rows[0]?.credential_secret_ref === 'string');

    // --- Unreachable source registers as UNREACHABLE -------------------------
    const dead = await call(
      'POST',
      '/database-instances',
      { ...instanceBody, name: 'dead-db', port: 55999 },
      auth,
    );
    check(
      'unreachable instance registers as UNREACHABLE',
      dead.status === 201 && dead.body.status === 'UNREACHABLE',
      String(dead.body.status),
    );
    check('connection error recorded', typeof dead.body.lastConnectionError === 'string');

    // --- Duplicate name -------------------------------------------------------
    const dup = await call('POST', '/database-instances', instanceBody, auth);
    check('duplicate instance name rejected', dup.status === 409, String(dup.status));

    // --- Cross-organisation isolation ----------------------------------------
    const outsider = { authorization: `Bearer ${viewerToken}`, 'x-organisation-id': viewerOrgId };
    const crossGet = await call('GET', `/database-instances/${instanceId}`, undefined, outsider);
    check('cross-org instance read denied', crossGet.status === 404, String(crossGet.status));

    // --- Backup intent + idempotency ------------------------------------------
    const idemKey = 'manual:test:req-1';
    const backup1 = await call(
      'POST',
      `/database-instances/${instanceId}/backups`,
      {},
      { ...auth, 'idempotency-key': idemKey },
    );
    check('backup requested', backup1.status === 201, JSON.stringify(backup1.body).slice(0, 200));
    const job1 = backup1.body.job as Record<string, unknown>;
    check('job starts QUEUED', job1?.status === 'QUEUED', String(job1?.status));
    check('first request not deduplicated', backup1.body.deduplicated === false);

    const backup2 = await call(
      'POST',
      `/database-instances/${instanceId}/backups`,
      {},
      { ...auth, 'idempotency-key': idemKey },
    );
    const job2 = backup2.body.job as Record<string, unknown>;
    check(
      'same idempotency key returns same job',
      backup2.body.deduplicated === true && job2?.id === job1?.id,
    );
    const jobCount = await admin.query(
      `SELECT count(*) AS n FROM backup_jobs WHERE idempotency_key = $1`,
      [idemKey],
    );
    check('exactly one job row exists', jobCount.rows[0].n === '1');
    const outboxCount = await admin.query(
      `SELECT count(*) AS n FROM outbox_events WHERE event_type = 'BACKUP_REQUESTED' AND published_at IS NULL`,
    );
    check('outbox holds the unpublished dispatch row', outboxCount.rows[0].n === '1');

    const backup3 = await call('POST', `/database-instances/${instanceId}/backups`, {}, auth);
    check(
      'second active job on same instance rejected',
      backup3.status === 409,
      String(backup3.status),
    );

    const jobGet = await call('GET', `/backup-jobs/${job1?.id}`, undefined, auth);
    check('backup job readable', jobGet.status === 200 && (jobGet.body.id as string) === job1?.id);
    const jobList = await call(
      'GET',
      `/backup-jobs?databaseInstanceId=${instanceId}`,
      undefined,
      auth,
    );
    check(
      'backup job list scoped to instance',
      Array.isArray(jobList.body) && (jobList.body as unknown[]).length === 1,
    );

    // --- Storage metrics -------------------------------------------------------
    // Seed two artifacts directly (the worker commits them in real flow) and
    // read the organisation storage summary.
    await admin.query(
      `INSERT INTO backup_artifacts (id, backup_job_id, s3_bucket, s3_key, s3_version_id, kms_key_id, size_bytes, sha256, engine_version, uploaded_at)
       VALUES (gen_random_uuid(), $1, 'b', 'k1', 'v1', 'key', 1500, md5('a'), '19.0', now())`,
      [job1?.id],
    );
    const jobRow = await admin.query(
      `INSERT INTO backup_jobs (id, organisation_id, database_instance_id, trigger, status, idempotency_key)
       VALUES (gen_random_uuid(), $1, $2, 'MANUAL', 'VERIFIED', 'manual:test:req-2') RETURNING id`,
      [orgId, instanceId],
    );
    await admin.query(
      `INSERT INTO backup_artifacts (id, backup_job_id, s3_bucket, s3_key, s3_version_id, kms_key_id, size_bytes, sha256, engine_version, uploaded_at)
       VALUES (gen_random_uuid(), $1, 'b', 'k2', 'v2', 'key', 2500, md5('b'), '19.0', now())`,
      [jobRow.rows[0].id],
    );
    const storage = await call('GET', '/organisations/current/storage', undefined, auth);
    check('storage endpoint responds', storage.status === 200, String(storage.status));
    check(
      'storage totals aggregate artifacts',
      storage.body.totalArtifacts === 2 && storage.body.totalBytes === 4000,
      JSON.stringify(storage.body).slice(0, 120),
    );
    const crossStorage = await call('GET', '/organisations/current/storage', undefined, outsider);
    check(
      'storage is org-scoped',
      crossStorage.status === 200 && crossStorage.body.totalArtifacts === 0,
      JSON.stringify(crossStorage.body).slice(0, 80),
    );

    // --- RBAC ------------------------------------------------------------------
    const viewerRegister = await call(
      'POST',
      '/database-instances',
      { ...instanceBody, name: 'viewer-db' },
      viewerAuth,
    );
    check(
      'VIEWER cannot register instances',
      viewerRegister.status === 403,
      String(viewerRegister.status),
    );
    const viewerBackup = await call(
      'POST',
      `/database-instances/${instanceId}/backups`,
      {},
      viewerAuth,
    );
    check(
      'VIEWER cannot trigger backups',
      viewerBackup.status === 403,
      String(viewerBackup.status),
    );
    const viewerList = await call('GET', '/database-instances', undefined, viewerAuth);
    check('VIEWER can list instances', viewerList.status === 200 && Array.isArray(viewerList.body));

    // --- Audit -----------------------------------------------------------------
    const audit = await admin.query(
      `SELECT count(*) AS n FROM audit_events WHERE action IN ('INSTANCE_REGISTERED', 'BACKUP_REQUESTED')`,
    );
    check(
      'audit rows written for registration and backup request',
      Number(audit.rows[0].n) >= 2,
      String(audit.rows[0].n),
    );
  } finally {
    api.kill();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  await admin.end();
  await platformPg.stop();
  await sourcePg.stop();
  process.exit(failures === 0 ? 0 : 1);
}

void main();
