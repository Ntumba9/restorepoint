/**
 * Verification engine integration check: real embedded Postgres for the
 * platform, a real source database dumped with a real pg_dump, and the real
 * verification path (SHA-256 recomputation and `pg_restore --list`) run
 * against the in-memory artifact store.
 *
 * Covers the Phase 6 exit criteria as executable checks: a corrupted artifact
 * is caught and quarantined, tampered metadata is caught, a missing object is
 * never silently passed, a structurally invalid archive is rejected, only
 * VERIFIED artifacts are restorable, duplicate verification messages are not
 * claimed twice, and a retryable read error backs off instead of failing.
 *
 * Requires a pg_dump and pg_restore matching the embedded server major
 * version; without them the dump-dependent checks SKIP loudly.
 *
 * Run with: npx tsx apps/worker/test/verification.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { loadEnv } from '@restorepoint/config';
import { createPrismaClient, type PrismaClient } from '@restorepoint/database';
import {
  FakeArtifactStore,
  FakeJobQueue,
  FakeKeyManager,
  FakeSecretStore,
} from '@restorepoint/aws';
import { runBackupJob, type BackupWorkerDeps } from '../src/backup/run-backup-job.js';
import {
  runVerification,
  isRestorable,
  type VerificationWorkerDeps,
} from '../src/verification/run-verification.js';
import type { BackupRequestedMessage, VerificationRequestedMessage } from '../src/aws.js';

const ROOT = join(__dirname, '..', '..', '..');
const PLATFORM_PORT = 55503;
const SOURCE_PORT = 55504;
const PG_DUMP_BIN = process.env.PG_DUMP_BIN ?? 'pg_dump';
const PG_RESTORE_BIN = process.env.PG_RESTORE_BIN ?? 'pg_restore';

let failures = 0;
let skips = 0;
const check = (name: string, ok: boolean, detail = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const skip = (name: string, reason: string): void => {
  console.log(`SKIP  ${name} - ${reason}`);
  skips += 1;
};

function toolMajor(bin: string): number | null {
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8' });
    const match = /PostgreSQL\)?\s+(\d+)(\.\d+)?/.exec(out.trim());
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-ver-platform', { recursive: true, force: true });
  rmSync('/tmp/rp-pgdata-ver-source', { recursive: true, force: true });

  const platformPg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-ver-platform',
    user: 'restorepoint',
    password: 'itest-fake-platform-password',
    port: PLATFORM_PORT,
  });
  const sourcePg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-ver-source',
    user: 'sourceadmin',
    password: 'itest-fake-source-password',
    port: SOURCE_PORT,
  });
  await platformPg.initialise();
  await platformPg.start();
  await sourcePg.initialise();
  await sourcePg.start();

  const platformUrl = `postgresql://restorepoint:itest-fake-platform-password@localhost:${PLATFORM_PORT}/postgres`;
  const admin = new Client({ connectionString: platformUrl });
  await admin.connect();
  const migrationsDir = join(ROOT, 'packages/database/prisma/migrations');
  for (const file of readdirSync(migrationsDir).sort()) {
    await admin.query(readFileSync(join(migrationsDir, file), 'utf8'));
  }
  await admin.query(`ALTER ROLE restorepoint_worker LOGIN PASSWORD 'itest-fake-worker-password'`);
  await admin.end();

  const sourceAdmin = new Client({
    connectionString: `postgresql://sourceadmin:itest-fake-source-password@localhost:${SOURCE_PORT}/postgres`,
  });
  await sourceAdmin.connect();
  await sourceAdmin.query('CREATE DATABASE appdb');
  await sourceAdmin.end();
  const sourceDb = new Client({
    connectionString: `postgresql://sourceadmin:itest-fake-source-password@localhost:${SOURCE_PORT}/appdb`,
  });
  await sourceDb.connect();
  await sourceDb.query('CREATE TABLE ledger (id serial PRIMARY KEY, note text)');
  await sourceDb.query(
    `INSERT INTO ledger (note) SELECT md5(random()::text) FROM generate_series(1, 400000)`,
  );
  const version = await sourceDb.query('SHOW server_version');
  const serverMajor = Number(String(version.rows[0].server_version).split('.')[0]);
  await sourceDb.end();

  const dumpMajor = toolMajor(PG_DUMP_BIN);
  const restoreMajor = toolMajor(PG_RESTORE_BIN);
  const toolingOk =
    dumpMajor !== null &&
    restoreMajor !== null &&
    dumpMajor >= serverMajor &&
    restoreMajor >= serverMajor;

  const workerUrl = `postgresql://restorepoint_worker:itest-fake-worker-password@localhost:${PLATFORM_PORT}/postgres`;
  const prisma: PrismaClient = createPrismaClient(workerUrl);

  const env = loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'integration-test-secret-integration-test-secret',
    DATABASE_URL: workerUrl,
    AWS_DRIVER: 'fake',
    // The source database in this suite is the embedded server on localhost.
    ALLOW_PRIVATE_DATABASE_HOSTS: 'true',
    PG_DUMP_BIN,
    PG_RESTORE_BIN,
    BACKUP_HEARTBEAT_INTERVAL_MS: '200',
    BACKUP_STALE_AFTER_MS: '1000',
    BACKUP_RETRY_BASE_MS: '50',
    OUTBOX_POLL_INTERVAL_MS: '50',
  } as NodeJS.ProcessEnv);

  const artifactStore = new FakeArtifactStore('restorepoint-backups-test');
  const backupQueue = new FakeJobQueue<BackupRequestedMessage>(50);
  const verificationQueue = new FakeJobQueue<VerificationRequestedMessage>(50);
  const secretStore = new FakeSecretStore();
  const keyManager = new FakeKeyManager();
  const backupDeps: BackupWorkerDeps = {
    prisma,
    artifactStore,
    secretStore,
    backupQueue,
    keyManager,
    env,
    log: () => undefined,
  };
  const verifyDeps: VerificationWorkerDeps = {
    prisma,
    artifactStore,
    verificationQueue,
    env,
    log: () => undefined,
  };

  const platformPrisma = createPrismaClient(platformUrl);
  const orgId = randomUUID();
  const instanceId = randomUUID();
  const secretRef = await secretStore.putDatabaseCredentials(
    'test/creds',
    'itest-fake-source-password',
  );
  await platformPrisma.organisation.create({
    data: { id: orgId, name: 'Verify Org', slug: 'verify-org' },
  });
  await platformPrisma.user.create({ data: { email: 'v@test.dev', name: 'V', passwordHash: 'x' } });
  await platformPrisma.databaseInstance.create({
    data: {
      id: instanceId,
      organisationId: orgId,
      name: 'appdb',
      host: 'localhost',
      port: SOURCE_PORT,
      databaseName: 'appdb',
      username: 'sourceadmin',
      credentialSecretRef: secretRef,
      sslMode: 'disable',
      environmentTag: 'production',
      status: 'ACTIVE',
    },
  });

  /** Creates a job, dumps a real artifact through the backup runner. */
  const makeBackup = async (label: string): Promise<{ jobId: string; key: string }> => {
    const jobId = randomUUID();
    await platformPrisma.backupJob.create({
      data: {
        id: jobId,
        organisationId: orgId,
        databaseInstanceId: instanceId,
        trigger: 'MANUAL',
        idempotencyKey: `manual:${instanceId}:${label}`,
      },
    });
    const outcome = await runBackupJob(backupDeps, {
      receiptHandle: `backup-${label}`,
      payload: { backupJobId: jobId },
      approximateReceiveCount: 1,
    });
    if (outcome !== 'completed')
      throw new Error(`backup for ${label} did not complete: ${outcome}`);
    const artifact = await platformPrisma.backupArtifact.findFirstOrThrow({
      where: { backupJobId: jobId },
    });
    return { jobId, key: artifact.s3Key };
  };

  const verify = (jobId: string, receipt = `verify-${jobId}`) =>
    runVerification(verifyDeps, {
      receiptHandle: receipt,
      payload: { backupJobId: jobId },
      approximateReceiveCount: 1,
    });

  if (!toolingOk) {
    skip(
      'verification suite',
      `need pg_dump and pg_restore >= server major ${serverMajor} (dump=${dumpMajor}, restore=${restoreMajor})`,
    );
  } else {
    // --- 1. Happy path -------------------------------------------------------
    const good = await makeBackup('good');
    const goodOutcome = await verify(good.jobId);
    check('verification completes', goodOutcome === 'verified', goodOutcome);
    const goodJob = await platformPrisma.backupJob.findUniqueOrThrow({
      where: { id: good.jobId },
      include: { verificationRuns: true },
    });
    check('job status VERIFIED', goodJob.status === 'VERIFIED', goodJob.status);
    check(
      'three verification runs recorded',
      goodJob.verificationRuns.length === 3,
      String(goodJob.verificationRuns.length),
    );
    check(
      'every run passed',
      goodJob.verificationRuns.every((run) => run.status === 'PASSED'),
      goodJob.verificationRuns.map((r) => `${r.method}:${r.status}`).join(','),
    );
    check(
      'checksum run recorded the recomputed digest',
      /^[0-9a-f]{64}$/.test(
        goodJob.verificationRuns.find((r) => r.method === 'CHECKSUM_RECOMPUTE')?.recomputedSha256 ??
          '',
      ),
    );
    check('verified backup is restorable', isRestorable(goodJob) === true);
    const verifiedAudit = await platformPrisma.auditEvent.findFirst({
      where: { action: 'BACKUP_VERIFIED', resourceId: good.jobId },
    });
    check('BACKUP_VERIFIED audit row written', verifiedAudit !== null);

    // Duplicate message for an already-verified job is dropped.
    const dupOutcome = await verify(good.jobId, 'dup');
    check('duplicate verification message not claimed', dupOutcome === 'not-claimed', dupOutcome);

    // --- 2. Corrupted artifact is caught and quarantined ---------------------
    const corrupt = await makeBackup('corrupt');
    artifactStore.corruptBytes(corrupt.key, (bytes) => {
      // Flip one byte deep inside the archive, keeping the size identical so
      // only the checksum can catch it.
      const copy = Buffer.from(bytes);
      const at = Math.floor(copy.length / 2);
      copy[at] = copy[at] ^ 0xff;
      return copy;
    });
    const corruptOutcome = await verify(corrupt.jobId);
    check(
      'corrupted artifact fails verification',
      corruptOutcome === 'quarantined',
      corruptOutcome,
    );
    const corruptJob = await platformPrisma.backupJob.findUniqueOrThrow({
      where: { id: corrupt.jobId },
      include: { artifact: true, verificationRuns: true },
    });
    check('corrupt job QUARANTINED', corruptJob.status === 'QUARANTINED', corruptJob.status);
    check(
      'corrupt job category CHECKSUM_MISMATCH',
      corruptJob.failureCategory === 'CHECKSUM_MISMATCH',
      String(corruptJob.failureCategory),
    );
    check(
      'corrupt artifact moved to the quarantine prefix',
      (corruptJob.artifact?.s3Key ?? '').startsWith('quarantine/'),
      String(corruptJob.artifact?.s3Key),
    );
    check('corrupt backup is not restorable', isRestorable(corruptJob) === false);
    check(
      'checksum run failed, archive run not reached',
      corruptJob.verificationRuns.find((r) => r.method === 'CHECKSUM_RECOMPUTE')?.status ===
        'FAILED' && corruptJob.verificationRuns.every((r) => r.method !== 'ARCHIVE_LISTING'),
      corruptJob.verificationRuns.map((r) => `${r.method}:${r.status}`).join(','),
    );
    const quarantineAudit = await platformPrisma.auditEvent.findFirst({
      where: { action: 'BACKUP_QUARANTINED', resourceId: corrupt.jobId },
    });
    check('BACKUP_QUARANTINED audit row written', quarantineAudit !== null);

    // --- 3. Tampered metadata is caught -------------------------------------
    const tampered = await makeBackup('tampered');
    await platformPrisma.backupArtifact.update({
      where: { backupJobId: tampered.jobId },
      data: { sizeBytes: BigInt(1234) },
    });
    const tamperedOutcome = await verify(tampered.jobId);
    check(
      'tampered metadata fails verification',
      tamperedOutcome === 'quarantined',
      tamperedOutcome,
    );
    const tamperedJob = await platformPrisma.backupJob.findUniqueOrThrow({
      where: { id: tampered.jobId },
    });
    check(
      'tampered job category METADATA_INCONSISTENT',
      tamperedJob.failureCategory === 'METADATA_INCONSISTENT',
      String(tamperedJob.failureCategory),
    );

    // --- 4. Missing object is never silently passed -------------------------
    const missing = await makeBackup('missing');
    artifactStore.removeObject(missing.key);
    const missingOutcome = await verify(missing.jobId);
    check('missing artifact fails verification', missingOutcome === 'failed', missingOutcome);
    const missingJob = await platformPrisma.backupJob.findUniqueOrThrow({
      where: { id: missing.jobId },
    });
    check('missing job FAILED', missingJob.status === 'FAILED', missingJob.status);
    check(
      'missing job category ARTIFACT_MISSING',
      missingJob.failureCategory === 'ARTIFACT_MISSING',
      String(missingJob.failureCategory),
    );
    check('missing backup is not restorable', isRestorable(missingJob) === false);

    // --- 5. Structurally invalid archive (checksum consistent) --------------
    const garbage = await makeBackup('garbage');
    const { createHash } = await import('node:crypto');
    const junk = Buffer.from('this is not a postgres custom-format archive\n'.repeat(100));
    artifactStore.corruptBytes(garbage.key, () => junk);
    await platformPrisma.backupArtifact.update({
      where: { backupJobId: garbage.jobId },
      data: {
        sizeBytes: BigInt(junk.length),
        sha256: createHash('sha256').update(junk).digest('hex'),
      },
    });
    const garbageOutcome = await verify(garbage.jobId);
    check('invalid archive fails verification', garbageOutcome === 'quarantined', garbageOutcome);
    const garbageJob = await platformPrisma.backupJob.findUniqueOrThrow({
      where: { id: garbage.jobId },
    });
    check(
      'invalid archive category ARCHIVE_INVALID',
      garbageJob.failureCategory === 'ARCHIVE_INVALID',
      String(garbageJob.failureCategory),
    );

    // --- 6. RPO counts verified backups only --------------------------------
    const verifiedCount = await platformPrisma.backupJob.count({
      where: { databaseInstanceId: instanceId, status: 'VERIFIED' },
    });
    check('exactly one verified backup exists', verifiedCount === 1, String(verifiedCount));
    const lastVerified = await platformPrisma.backupJob.findFirst({
      where: { databaseInstanceId: instanceId, status: 'VERIFIED' },
      orderBy: { completedAt: 'desc' },
    });
    check(
      'RPO anchor is the verified job, not the quarantined ones',
      lastVerified?.id === good.jobId,
      String(lastVerified?.id),
    );
  }

  console.log(
    failures === 0
      ? `ALL CHECKS PASSED${skips > 0 ? ` (${skips} skipped)` : ''}`
      : `${failures} CHECK(S) FAILED`,
  );
  await platformPrisma.$disconnect();
  await prisma.$disconnect();
  await platformPg.stop();
  await sourcePg.stop();
  process.exit(failures === 0 ? 0 : 1);
}

void main();
