/**
 * Restore engine integration check: a real embedded Postgres for the platform,
 * a real seeded source database dumped with a real pg_dump and verified with a
 * real pg_restore, then restored into an isolated target database through the
 * real restore path.
 *
 * Covers the Phase 7 exit criteria as executable checks: backup -> verify ->
 * restore -> verify -> READY with RTO recorded; a corrupted artifact aborts
 * before anything is restored and leaves no target behind; a deleted object,
 * an unverified backup and an unusable archive all fail cleanly with their own
 * category; a restore cannot be claimed twice; a crashed restore is re-driven;
 * and post-restore verification catches a restored database that lost a table.
 *
 * Requires pg_dump and pg_restore matching the embedded server major version;
 * without them the dump-dependent checks SKIP loudly.
 *
 * Run with: npx tsx apps/worker/test/restore.integration.ts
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
  type VerificationWorkerDeps,
} from '../src/verification/run-verification.js';
import { listArchive } from '../src/verification/pgrestore.js';
import { runRestore, type RestoreWorkerDeps } from '../src/restore/run-restore-job.js';
import { recoverStaleRestores } from '../src/restore/recovery.js';
import { parseArchiveToc, runPostRestoreChecks } from '../src/restore/post-checks.js';
import type {
  BackupRequestedMessage,
  RestoreRequestedMessage,
  VerificationRequestedMessage,
} from '../src/aws.js';

const ROOT = join(__dirname, '..', '..', '..');
const PLATFORM_PORT = 55505;
const SOURCE_PORT = 55506;
const PG_DUMP_BIN = process.env.PG_DUMP_BIN ?? 'pg_dump';
const PG_RESTORE_BIN = process.env.PG_RESTORE_BIN ?? 'pg_restore';
const TARGET_PREFIX = 'rp_restore_itest_';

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
  rmSync('/tmp/rp-pgdata-rest-platform', { recursive: true, force: true });
  rmSync('/tmp/rp-pgdata-rest-source', { recursive: true, force: true });

  const platformPg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-rest-platform',
    user: 'restorepoint',
    password: 'itest-fake-platform-password',
    port: PLATFORM_PORT,
  });
  const sourcePg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-rest-source',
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

  // Seeded source database: two tables, a sequence, an index and real rows.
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
  await sourceDb.query(
    `CREATE TABLE ledger (id serial PRIMARY KEY, note text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  );
  await sourceDb.query(
    `INSERT INTO ledger (note) SELECT md5(random()::text) FROM generate_series(1, 5000)`,
  );
  await sourceDb.query(`CREATE INDEX ledger_note_idx ON ledger (note)`);
  await sourceDb.query(
    `CREATE TABLE customers (id serial PRIMARY KEY, email text NOT NULL UNIQUE)`,
  );
  await sourceDb.query(
    `INSERT INTO customers (email) SELECT 'itest-fake-' || i || '@example.test' FROM generate_series(1, 100) AS i`,
  );
  const sourceCounts = {
    ledger: Number((await sourceDb.query('SELECT count(*)::text AS n FROM ledger')).rows[0].n),
    customers: Number(
      (await sourceDb.query('SELECT count(*)::text AS n FROM customers')).rows[0].n,
    ),
  };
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
    RESTORE_TARGET_PREFIX: TARGET_PREFIX,
    RESTORE_MAX_ATTEMPTS: '1',
    BACKUP_HEARTBEAT_INTERVAL_MS: '200',
    BACKUP_STALE_AFTER_MS: '1000',
    BACKUP_RETRY_BASE_MS: '50',
    OUTBOX_POLL_INTERVAL_MS: '50',
  } as NodeJS.ProcessEnv);

  const artifactStore = new FakeArtifactStore('restorepoint-backups-test');
  const backupQueue = new FakeJobQueue<BackupRequestedMessage>(50);
  const verificationQueue = new FakeJobQueue<VerificationRequestedMessage>(50);
  const restoreQueue = new FakeJobQueue<RestoreRequestedMessage>(50);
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
  const restoreDeps: RestoreWorkerDeps = {
    prisma,
    artifactStore,
    secretStore,
    restoreQueue,
    env,
    log: () => undefined,
  };

  const platformPrisma = createPrismaClient(platformUrl);
  const orgId = randomUUID();
  const instanceId = randomUUID();
  const requesterId = randomUUID();
  const approverId = randomUUID();
  const secretRef = await secretStore.putDatabaseCredentials(
    'test/creds',
    'itest-fake-source-password',
  );
  await platformPrisma.organisation.create({
    data: { id: orgId, name: 'Restore Org', slug: 'restore-org' },
  });
  await platformPrisma.user.createMany({
    data: [
      { id: requesterId, email: 'requester@test.dev', name: 'Requester', passwordHash: 'x' },
      { id: approverId, email: 'approver@test.dev', name: 'Approver', passwordHash: 'x' },
    ],
  });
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

  /** Dumps a real artifact through the backup runner. */
  const makeBackup = async (label: string): Promise<string> => {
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
    return jobId;
  };

  const verify = (jobId: string) =>
    runVerification(verifyDeps, {
      receiptHandle: `verify-${jobId}`,
      payload: { backupJobId: jobId },
      approximateReceiveCount: 1,
    });

  /** Creates a restore job already approved by a second person. */
  const makeApprovedRestore = async (backupJobId: string, label: string) => {
    const artifact = await platformPrisma.backupArtifact.findFirstOrThrow({
      where: { backupJobId },
    });
    return platformPrisma.restoreJob.create({
      data: {
        organisationId: orgId,
        backupArtifactId: artifact.id,
        targetDescription: `itest drill ${label}`,
        requestedById: requesterId,
        approvedById: approverId,
        approvedAt: new Date(),
        status: 'APPROVED',
        rtoTargetMinutes: 30,
        idempotencyKey: `restore:${artifact.id}:${label}`,
      },
    });
  };

  const runRestoreJob = (jobId: string, receipt = `restore-${jobId}`) =>
    runRestore(restoreDeps, {
      receiptHandle: receipt,
      payload: { restoreJobId: jobId },
      approximateReceiveCount: 1,
    });

  const targetDbCount = async (): Promise<number> => {
    const result = await admin.query(
      'SELECT count(*)::text AS n FROM pg_database WHERE datname LIKE $1',
      [`${TARGET_PREFIX}%`],
    );
    return Number(result.rows[0].n);
  };

  const connectTarget = (databaseName: string) =>
    new Client({
      host: 'localhost',
      port: SOURCE_PORT,
      user: 'sourceadmin',
      password: 'itest-fake-source-password',
      database: databaseName,
      ssl: false,
    });

  try {
    if (!toolingOk) {
      skip(
        'restore suite',
        `need pg_dump and pg_restore >= server major ${serverMajor} (dump=${dumpMajor}, restore=${restoreMajor})`,
      );
    } else {
      // --- 1. Full drill: backup -> verify -> restore -> verify -> READY ------
      const backupJobId = await makeBackup('drill');
      const verified = await verify(backupJobId);
      check('backup verified before restore', verified === 'verified', verified);
      const restoreJob = await makeApprovedRestore(backupJobId, 'drill');

      const outcome = await runRestoreJob(restoreJob.id);
      check('restore reaches READY', outcome === 'ready', outcome);

      const ready = await platformPrisma.restoreJob.findUniqueOrThrow({
        where: { id: restoreJob.id },
        include: { checks: true },
      });
      check('job status READY', ready.status === 'READY', ready.status);
      check('readyAt recorded', ready.readyAt !== null);
      check(
        'RTO recorded in minutes',
        ready.rtoActualMinutes !== null && ready.rtoActualMinutes >= 0,
        String(ready.rtoActualMinutes),
      );
      check(
        'isolated target named on the job',
        (ready.targetDatabase ?? '').startsWith(TARGET_PREFIX),
        String(ready.targetDatabase),
      );
      check(
        'five checks recorded',
        ready.checks.length === 5,
        ready.checks.map((row) => `${row.method}:${row.status}`).join(','),
      );
      check(
        'every restore check passed',
        ready.checks.every((row) => row.status === 'PASSED'),
        ready.checks.map((row) => `${row.method}:${row.status}`).join(','),
      );
      check(
        'checksum check recorded both digests',
        typeof (
          ready.checks.find((row) => row.method === 'SOURCE_CHECKSUM')?.report as {
            recorded?: string;
          }
        )?.recorded === 'string',
      );
      check(
        'row counts recorded without a false comparison',
        (ready.checks.find((row) => row.method === 'ROW_COUNTS')?.report as { compared?: boolean })
          ?.compared === false,
      );
      check(
        'failure detail carries no credential',
        !JSON.stringify(ready).includes('itest-fake-source-password'),
      );

      const readyAudit = await platformPrisma.auditEvent.findFirst({
        where: { action: 'RESTORE_READY', resourceId: restoreJob.id },
      });
      check('RESTORE_READY audit row written', readyAudit !== null);

      // The restored data itself: row counts match the seeded source.
      const target = connectTarget(String(ready.targetDatabase));
      await target.connect();
      const restoredLedger = Number(
        (await target.query('SELECT count(*)::text AS n FROM ledger')).rows[0].n,
      );
      const restoredCustomers = Number(
        (await target.query('SELECT count(*)::text AS n FROM customers')).rows[0].n,
      );
      check(
        'restored ledger row count matches the source',
        restoredLedger === sourceCounts.ledger,
        `${restoredLedger} vs ${sourceCounts.ledger}`,
      );
      check(
        'restored customers row count matches the source',
        restoredCustomers === sourceCounts.customers,
        `${restoredCustomers} vs ${sourceCounts.customers}`,
      );
      const indexRow = await target.query(
        `SELECT count(*)::text AS n FROM pg_indexes WHERE indexname = 'ledger_note_idx'`,
      );
      check('restored index present', Number(indexRow.rows[0].n) === 1);

      // --- 2. A restore cannot be claimed twice ------------------------------
      const dup = await runRestoreJob(restoreJob.id, 'restore-dup');
      check('duplicate restore message not claimed', dup === 'not-claimed', dup);

      const requestedOnly = await platformPrisma.restoreJob.create({
        data: {
          organisationId: orgId,
          backupArtifactId: ready.backupArtifactId,
          targetDescription: 'itest unapproved',
          requestedById: requesterId,
          idempotencyKey: `restore:${ready.backupArtifactId}:unapproved`,
        },
      });
      const unapprovedOutcome = await runRestoreJob(requestedOnly.id, 'restore-unapproved');
      check(
        'an unapproved restore is never executed',
        unapprovedOutcome === 'not-claimed',
        unapprovedOutcome,
      );

      // --- 3. Post-restore verification catches a lost table ------------------
      const artifact = await platformPrisma.backupArtifact.findFirstOrThrow({
        where: { backupJobId },
      });
      const stream = await artifactStore.openReadStream({
        bucket: artifact.s3Bucket,
        key: artifact.s3Key,
        versionId: artifact.s3VersionId,
      });
      const toc = parseArchiveToc((await listArchive(PG_RESTORE_BIN, stream)).entries);
      check('archive table of contents parsed', toc.length > 0, String(toc.length));
      await target.query('DROP TABLE ledger');
      const mismatchChecks = await runPostRestoreChecks(target, toc);
      const schemaCheck = mismatchChecks.find((row) => row.method === 'SCHEMA_INTEGRITY');
      check(
        'missing restored table fails schema integrity',
        schemaCheck?.passed === false,
        JSON.stringify(schemaCheck?.report).slice(0, 200),
      );
      check(
        'row-count check still passes on the remaining table',
        mismatchChecks.find((row) => row.method === 'ROW_COUNTS')?.passed === true,
      );
      await target.end();

      // --- 4. Corrupt artifact aborts before restoring anything ---------------
      const corruptBackup = await makeBackup('corrupt');
      await verify(corruptBackup);
      const corruptArtifact = await platformPrisma.backupArtifact.findFirstOrThrow({
        where: { backupJobId: corruptBackup },
      });
      artifactStore.corruptBytes(corruptArtifact.s3Key, (bytes) => {
        const copy = Buffer.from(bytes);
        const at = Math.floor(copy.length / 2);
        copy[at] = copy[at] ^ 0xff;
        return copy;
      });
      const targetsBefore = await targetDbCount();
      const corruptRestore = await makeApprovedRestore(corruptBackup, 'corrupt');
      const corruptOutcome = await runRestoreJob(corruptRestore.id);
      check('corrupt artifact restore fails', corruptOutcome === 'failed', corruptOutcome);
      const corruptJob = await platformPrisma.restoreJob.findUniqueOrThrow({
        where: { id: corruptRestore.id },
      });
      check(
        'category SOURCE_ARTIFACT_CORRUPT',
        corruptJob.failureCategory === 'SOURCE_ARTIFACT_CORRUPT',
        String(corruptJob.failureCategory),
      );
      check('failed restore keeps no target', corruptJob.targetDatabase === null);
      check(
        'failed restore leaves no target database behind',
        (await targetDbCount()) === targetsBefore,
        `${await targetDbCount()} vs ${targetsBefore}`,
      );
      const failedAudit = await platformPrisma.auditEvent.findFirst({
        where: { action: 'RESTORE_FAILED', resourceId: corruptRestore.id },
      });
      check('RESTORE_FAILED audit row written', failedAudit !== null);

      // --- 5. Deleted object fails as ARTIFACT_MISSING ------------------------
      const missingBackup = await makeBackup('missing');
      await verify(missingBackup);
      const missingArtifact = await platformPrisma.backupArtifact.findFirstOrThrow({
        where: { backupJobId: missingBackup },
      });
      artifactStore.removeObject(missingArtifact.s3Key);
      const missingRestore = await makeApprovedRestore(missingBackup, 'missing');
      const missingOutcome = await runRestoreJob(missingRestore.id);
      const missingJob = await platformPrisma.restoreJob.findUniqueOrThrow({
        where: { id: missingRestore.id },
      });
      check('missing artifact restore fails', missingOutcome === 'failed', missingOutcome);
      check(
        'category ARTIFACT_MISSING',
        missingJob.failureCategory === 'ARTIFACT_MISSING',
        String(missingJob.failureCategory),
      );

      // --- 6. An unverified backup is refused ---------------------------------
      const unverifiedBackup = await makeBackup('unverified');
      const unverifiedArtifact = await platformPrisma.backupArtifact.findFirstOrThrow({
        where: { backupJobId: unverifiedBackup },
      });
      const unverifiedRestore = await platformPrisma.restoreJob.create({
        data: {
          organisationId: orgId,
          backupArtifactId: unverifiedArtifact.id,
          targetDescription: 'itest unverified',
          requestedById: requesterId,
          approvedById: approverId,
          approvedAt: new Date(),
          status: 'APPROVED',
          idempotencyKey: `restore:${unverifiedArtifact.id}:unverified`,
        },
      });
      const unverifiedOutcome = await runRestoreJob(unverifiedRestore.id);
      const unverifiedJob = await platformPrisma.restoreJob.findUniqueOrThrow({
        where: { id: unverifiedRestore.id },
      });
      check(
        'unverified backup cannot be restored',
        unverifiedOutcome === 'failed',
        unverifiedOutcome,
      );
      check(
        'category ARTIFACT_NOT_VERIFIED',
        unverifiedJob.failureCategory === 'ARTIFACT_NOT_VERIFIED',
        String(unverifiedJob.failureCategory),
      );
      check(
        'no target provisioned for a refused restore',
        unverifiedJob.targetDatabase === null && (await targetDbCount()) === targetsBefore,
      );

      // --- 7. Unusable archive with a valid checksum fails at restore ---------
      const garbage = await artifactStore.uploadStream({
        key: `org/${orgId}/backups/${instanceId}/garbage.dump`,
        organisationId: orgId,
        body: (async function* () {
          yield Buffer.from('this is not a pg_dump archive, but its checksum is correct');
        })(),
      });
      const garbageJobId = randomUUID();
      await platformPrisma.backupJob.create({
        data: {
          id: garbageJobId,
          organisationId: orgId,
          databaseInstanceId: instanceId,
          trigger: 'MANUAL',
          status: 'VERIFIED',
          idempotencyKey: `manual:${instanceId}:garbage`,
          completedAt: new Date(),
        },
      });
      await platformPrisma.backupArtifact.create({
        data: {
          backupJobId: garbageJobId,
          s3Bucket: 'restorepoint-backups-test',
          s3Key: `org/${orgId}/backups/${instanceId}/garbage.dump`,
          s3VersionId: garbage.artifact.versionId,
          kmsKeyId: 'itest-fake-kms-key',
          sizeBytes: BigInt(garbage.sizeBytes),
          sha256: garbage.sha256,
          engineVersion: '19.0',
          uploadedAt: new Date(),
        },
      });
      const garbageRestore = await makeApprovedRestore(garbageJobId, 'garbage');
      const garbageOutcome = await runRestoreJob(garbageRestore.id);
      const garbageRow = await platformPrisma.restoreJob.findUniqueOrThrow({
        where: { id: garbageRestore.id },
      });
      check('unusable archive restore fails', garbageOutcome === 'failed', garbageOutcome);
      check(
        'category RESTORE_ERROR',
        garbageRow.failureCategory === 'RESTORE_ERROR',
        String(garbageRow.failureCategory),
      );
      check('unusable archive leaves no target behind', (await targetDbCount()) === targetsBefore);

      // --- 8. A crashed restore is re-driven ---------------------------------
      const crashed = await makeApprovedRestore(backupJobId, 'crashed');
      await platformPrisma.restoreJob.update({
        where: { id: crashed.id },
        data: {
          status: 'RESTORING',
          attempt: 1,
          heartbeatAt: new Date(Date.now() - env.BACKUP_STALE_AFTER_MS - 5_000),
        },
      });
      const requeued = await recoverStaleRestores(
        prisma,
        env.BACKUP_STALE_AFTER_MS,
        () => undefined,
      );
      const recovered = await platformPrisma.restoreJob.findUniqueOrThrow({
        where: { id: crashed.id },
      });
      check(
        'stale restore re-driven',
        requeued >= 1 && recovered.status === 'APPROVED',
        recovered.status,
      );
      const outboxRow = await platformPrisma.outboxEvent.findFirst({
        where: { eventType: 'RESTORE_REQUESTED' },
      });
      check('re-drive enqueues through the outbox', outboxRow !== null);
      const redriveAudit = await platformPrisma.auditEvent.findFirst({
        where: { action: 'RESTORE_REQUEUED_AFTER_CRASH', resourceId: crashed.id },
      });
      check('re-drive is audited', redriveAudit !== null);

      // The re-driven job can then actually run to READY.
      const redriveOutcome = await runRestoreJob(crashed.id, 'restore-redrive');
      check('re-driven restore completes', redriveOutcome === 'ready', redriveOutcome);
    }
  } finally {
    await admin.end().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    await platformPrisma.$disconnect().catch(() => undefined);
    await platformPg.stop().catch(() => undefined);
    await sourcePg.stop().catch(() => undefined);
  }

  console.log(
    `\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}${skips ? ` (${skips} skipped)` : ''}`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((error: unknown) => {
  console.error('restore integration run crashed:', error);
  process.exit(1);
});
