/**
 * Restore approval integration check against a real API instance backed by
 * embedded Postgres. This is the governance half of the restore engine: the
 * worker that executes a restore is covered by the worker suite.
 *
 * Covers: only a VERIFIED backup can be requested, request -> approve with
 * four-eyes, self-approval refused for an ADMIN and allowed as OWNER
 * break-glass (recorded), double approval refused, rejection with a reason,
 * viewer cannot request, cross-organisation isolation, and approval writing
 * the outbox row the dispatcher publishes.
 *
 * Run with: npx tsx apps/api/test/restores.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const ROOT = join(__dirname, '..', '..', '..');
const PLATFORM_PORT = 55507;
const API_PORT = 3997;

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-restoreapi', { recursive: true, force: true });
  const platformPg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-restoreapi',
    user: 'restorepoint',
    password: 'itest-fake-platform-password',
    port: PLATFORM_PORT,
  });
  await platformPg.initialise();
  await platformPg.start();

  const databaseUrl = `postgresql://restorepoint:itest-fake-platform-password@localhost:${PLATFORM_PORT}/postgres`;
  const admin = new Client({ connectionString: databaseUrl });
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
    let up = false;
    for (let i = 0; i < 60; i += 1) {
      const res = await fetch(`${base}/health`).catch(() => null);
      if (res?.ok) {
        up = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!up) throw new Error(`API did not boot: ${apiLog.slice(-1500)}`);

    const register = async (email: string, orgName: string, password: string) => {
      const res = await call('POST', '/auth/register', {
        email,
        name: email.split('@')[0],
        password,
        organisationName: orgName,
      });
      const userId = (await admin.query('SELECT id FROM users WHERE email = $1', [email])).rows[0]
        .id as string;
      return { token: res.body.accessToken as string, userId };
    };

    const owner = await register('owner@restore.dev', 'Restore Org', 'itest-owner-password');
    const adminUser = await register('admin@restore.dev', 'Admin Home', 'itest-admin-password');
    const operator = await register(
      'operator@restore.dev',
      'Operator Home',
      'itest-operator-password',
    );
    const viewer = await register('viewer@restore.dev', 'Viewer Home', 'itest-viewer-password');
    const outsider = await register(
      'outsider@restore.dev',
      'Outside Org',
      'itest-outside-password',
    );

    const orgId = (await admin.query("SELECT id FROM organisations WHERE slug = 'restore-org'"))
      .rows[0].id as string;
    const outsideOrgId = (
      await admin.query("SELECT id FROM organisations WHERE slug = 'outside-org'")
    ).rows[0].id as string;

    await admin.query(
      `INSERT INTO memberships (user_id, organisation_id, role) VALUES ($1,$2,'ADMIN'), ($3,$2,'OPERATOR'), ($4,$2,'VIEWER')`,
      [adminUser.userId, orgId, operator.userId, viewer.userId],
    );

    const authFor = (token: string, org = orgId) => ({
      authorization: `Bearer ${token}`,
      'x-organisation-id': org,
    });
    const ownerAuth = authFor(owner.token);
    const adminAuth = authFor(adminUser.token);
    const operatorAuth = authFor(operator.token);
    const viewerAuth = authFor(viewer.token);
    const outsiderAuth = authFor(outsider.token, outsideOrgId);

    // Seed: an ACTIVE instance, one VERIFIED backup with an artifact, one
    // backup that never verified.
    const instanceId = randomUUID();
    const now = new Date().toISOString();
    await admin.query(
      `INSERT INTO database_instances
         (id, organisation_id, name, host, port, database_name, username,
          credential_secret_ref, ssl_mode, environment_tag, status, created_at, updated_at)
       VALUES ($1,$2,'appdb','localhost',5432,'appdb','appuser','test/creds','disable','production','ACTIVE',$3,$3)`,
      [instanceId, orgId, now],
    );

    const seedBackup = async (status: string, label: string) => {
      const jobId = randomUUID();
      const artifactId = randomUUID();
      await admin.query(
        `INSERT INTO backup_jobs
           (id, organisation_id, database_instance_id, trigger, status, idempotency_key, queued_at, completed_at)
         VALUES ($1,$2,$3,'MANUAL',$4,$5,$6,$6)`,
        [jobId, orgId, instanceId, status, `manual:${instanceId}:${label}`, now],
      );
      await admin.query(
        `INSERT INTO backup_artifacts
           (id, backup_job_id, s3_bucket, s3_key, s3_version_id, kms_key_id, size_bytes,
            sha256, format, engine_version, uploaded_at)
         VALUES ($1,$2,'restorepoint-backups-test',$3,'1','itest-fake-kms-key',4096,
            'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','PGDUMP_CUSTOM','19.0',$4)`,
        [artifactId, jobId, `org/${orgId}/backups/${instanceId}/${label}.dump`, now],
      );
      return { jobId, artifactId };
    };

    const verified = await seedBackup('VERIFIED', 'verified');
    const unverified = await seedBackup('VERIFYING', 'unverified');

    // --- 1. Request -----------------------------------------------------------
    const created = await call(
      'POST',
      '/restores',
      {
        backupArtifactId: verified.artifactId,
        targetDescription: 'drill: recover orders database',
        rtoTargetMinutes: 60,
      },
      { ...operatorAuth, 'idempotency-key': 'restore-itest-1' },
    );
    check('restore requested', created.status === 201, JSON.stringify(created.body).slice(0, 200));
    const restore = created.body.restore as Record<string, unknown>;
    const restoreId = restore?.id as string;
    check('starts REQUESTED', restore?.status === 'REQUESTED', String(restore?.status));
    check('requester recorded', restore?.requestedById === operator.userId);
    check('not self-approved', restore?.selfApproved === false);
    check(
      'RPO for the restore reported',
      typeof restore?.rpoMinutes === 'number',
      String(restore?.rpoMinutes),
    );
    check(
      'backup status visible on the restore',
      restore?.backupStatus === 'VERIFIED',
      String(restore?.backupStatus),
    );

    const idempotent = await call(
      'POST',
      '/restores',
      { backupArtifactId: verified.artifactId, targetDescription: 'drill again' },
      { ...operatorAuth, 'idempotency-key': 'restore-itest-1' },
    );
    check(
      'repeat request with the same key deduplicated',
      idempotent.body.deduplicated === true &&
        (idempotent.body.restore as Record<string, unknown>)?.id === restoreId,
    );

    // --- 2. Only verified backups can be restored ----------------------------
    const notVerified = await call(
      'POST',
      '/restores',
      { backupArtifactId: unverified.artifactId, targetDescription: 'unverified drill' },
      operatorAuth,
    );
    check('unverified artifact refused', notVerified.status === 422, String(notVerified.status));

    // --- 3. RBAC -------------------------------------------------------------
    const viewerRequest = await call(
      'POST',
      '/restores',
      { backupArtifactId: verified.artifactId, targetDescription: 'viewer drill' },
      viewerAuth,
    );
    check(
      'VIEWER cannot request a restore',
      viewerRequest.status === 403,
      String(viewerRequest.status),
    );

    const operatorApprove = await call('POST', `/restores/${restoreId}/approve`, {}, operatorAuth);
    check(
      'OPERATOR cannot approve',
      operatorApprove.status === 403,
      String(operatorApprove.status),
    );

    // --- 4. Four-eyes: an ADMIN cannot approve their own request -------------
    const adminOwn = await call(
      'POST',
      '/restores',
      { backupArtifactId: verified.artifactId, targetDescription: 'admin self drill' },
      adminAuth,
    );
    const adminOwnId = (adminOwn.body.restore as Record<string, unknown>)?.id as string;
    const selfApprove = await call('POST', `/restores/${adminOwnId}/approve`, {}, adminAuth);
    check(
      'ADMIN cannot approve their own request',
      selfApprove.status === 403,
      `${selfApprove.status} ${JSON.stringify(selfApprove.body).slice(0, 120)}`,
    );

    // --- 5. A second person approves -----------------------------------------
    const approved = await call('POST', `/restores/${restoreId}/approve`, {}, adminAuth);
    check(
      'ADMIN approves another person request',
      approved.status === 201,
      String(approved.status),
    );
    const approvedBody = approved.body as Record<string, unknown>;
    check('status APPROVED', approvedBody.status === 'APPROVED', String(approvedBody.status));
    check('approver recorded', approvedBody.approvedById === adminUser.userId);
    check('approvedAt recorded', typeof approvedBody.approvedAt === 'string');

    const outbox = await admin.query(
      `SELECT payload FROM outbox_events WHERE event_type = 'RESTORE_REQUESTED' AND payload->>'restoreJobId' = $1`,
      [restoreId],
    );
    check('approval enqueues the restore through the outbox', outbox.rowCount === 1);
    const approveAudit = await admin.query(
      `SELECT metadata FROM audit_events WHERE action = 'RESTORE_APPROVED' AND resource_id = $1`,
      [restoreId],
    );
    check(
      'RESTORE_APPROVED audit row records selfApproved',
      approveAudit.rowCount === 1 && approveAudit.rows[0].metadata.selfApproved === false,
      JSON.stringify(approveAudit.rows[0]?.metadata ?? {}),
    );

    const doubleApprove = await call('POST', `/restores/${restoreId}/approve`, {}, adminAuth);
    check('second approval refused', doubleApprove.status === 409, String(doubleApprove.status));

    // --- 6. Rejection with a reason ------------------------------------------
    const toReject = await call(
      'POST',
      '/restores',
      { backupArtifactId: verified.artifactId, targetDescription: 'drill to reject' },
      operatorAuth,
    );
    const rejectId = (toReject.body.restore as Record<string, unknown>)?.id as string;
    const rejected = await call(
      'POST',
      `/restores/${rejectId}/reject`,
      { reason: 'wrong artifact for this incident' },
      adminAuth,
    );
    check('rejection recorded', rejected.status === 201, String(rejected.status));
    check(
      'status REJECTED with reason',
      rejected.body.status === 'REJECTED' &&
        rejected.body.rejectionReason === 'wrong artifact for this incident',
      JSON.stringify(rejected.body).slice(0, 160),
    );
    const rejectAudit = await admin.query(
      `SELECT count(*)::text AS n FROM audit_events WHERE action = 'RESTORE_REJECTED' AND resource_id = $1`,
      [rejectId],
    );
    check('RESTORE_REJECTED audit row written', rejectAudit.rows[0].n === '1');

    // --- 7. OWNER break-glass self-approval is allowed and recorded ----------
    const ownerOwn = await call(
      'POST',
      '/restores',
      { backupArtifactId: verified.artifactId, targetDescription: 'owner break-glass drill' },
      ownerAuth,
    );
    const ownerOwnId = (ownerOwn.body.restore as Record<string, unknown>)?.id as string;
    const breakGlass = await call('POST', `/restores/${ownerOwnId}/approve`, {}, ownerAuth);
    check(
      'OWNER may self-approve as break-glass',
      breakGlass.status === 201,
      String(breakGlass.status),
    );
    check('selfApproved recorded on the row', breakGlass.body.selfApproved === true);
    const breakGlassAudit = await admin.query(
      `SELECT metadata FROM audit_events WHERE action = 'RESTORE_APPROVED' AND resource_id = $1`,
      [ownerOwnId],
    );
    check(
      'break-glass audit row is marked selfApproved',
      breakGlassAudit.rowCount === 1 && breakGlassAudit.rows[0].metadata.selfApproved === true,
      JSON.stringify(breakGlassAudit.rows[0]?.metadata ?? {}),
    );

    // --- 8. Cross-organisation isolation -------------------------------------
    const crossGet = await call('GET', `/restores/${restoreId}`, undefined, outsiderAuth);
    check('cross-org restore read denied', crossGet.status === 404, String(crossGet.status));
    const crossApprove = await call('POST', `/restores/${rejectId}/approve`, {}, outsiderAuth);
    check('cross-org approval denied', crossApprove.status === 404, String(crossApprove.status));

    // --- 9. Complete only from READY -----------------------------------------
    const premature = await call('POST', `/restores/${restoreId}/complete`, {}, operatorAuth);
    check('complete refused unless READY', premature.status === 409, String(premature.status));

    const list = await call('GET', '/restores', undefined, ownerAuth);
    check(
      'list returns the organisation restores',
      Array.isArray(list.body) && list.body.length >= 4,
    );
  } finally {
    api.kill('SIGTERM');
    await admin.end().catch(() => undefined);
    await platformPg.stop().catch(() => undefined);
  }

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((error: unknown) => {
  console.error('restore API integration run crashed:', error);
  process.exit(1);
});
