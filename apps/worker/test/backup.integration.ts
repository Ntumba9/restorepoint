/**
 * Backup engine integration check: real embedded Postgres on both sides
 * (platform metadata and a source database with real data), real pg_dump
 * streaming through the pipeline, in-memory AWS drivers, and the worker
 * connecting as the least-privilege restorepoint_worker role.
 *
 * Covers: end-to-end backup with checksum + pg_restore --list validation,
 * duplicate claim handling, crash re-drive via heartbeat recovery, retry
 * backoff on an unreachable source, permanent failure on bad credentials,
 * and permanent failure on a missing database.
 *
 * Requires a pg_dump whose major version matches the embedded server (19).
 * Set PG_DUMP_BIN / PG_RESTORE_BIN; the suite SKIPs loudly without them.
 *
 * Run with: npx tsx apps/worker/test/backup.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { recoverStaleJobs } from '../src/backup/recovery.js';
import { publishPendingOutboxEvents } from '../src/outbox/dispatcher.js';
import { emitHealthSignals } from '../src/signals/health.js';
import { createLogger } from '@restorepoint/observability';
import type { BackupRequestedMessage, VerificationRequestedMessage } from '../src/aws.js';

const ROOT = join(__dirname, '..', '..', '..');
const PLATFORM_PORT = 55498;
const SOURCE_PORT = 55499;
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

function platformAuthWith(
  auth: { user: string; password: string },
  port: number,
  database: string,
) {
  return { host: 'localhost', port, database, user: auth.user, password: auth.password };
}

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-backup-platform', { recursive: true, force: true });
  rmSync('/tmp/rp-pgdata-backup-source', { recursive: true, force: true });

  const platformPg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-backup-platform',
    user: 'restorepoint',
    password: 'itest-fake-platform-password',
    port: PLATFORM_PORT,
  });
  const sourcePg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-backup-source',
    user: 'sourceadmin',
    password: 'itest-fake-source-password',
    port: SOURCE_PORT,
  });
  await platformPg.initialise();
  await platformPg.start();
  await sourcePg.initialise();
  await sourcePg.start();

  // Platform schema.
  const platformAuth = { user: 'restorepoint', password: 'itest-fake-platform-password' };
  const platformUrl = `postgresql://${platformAuth.user}:${platformAuth.password}@localhost:${PLATFORM_PORT}/postgres`;
  const admin = new Client(platformAuthWith(platformAuth, PLATFORM_PORT, 'postgres'));
  await admin.connect();
  const migrationsDir = join(ROOT, 'packages/database/prisma/migrations');
  for (const file of readdirSync(migrationsDir).sort()) {
    await admin.query(readFileSync(join(migrationsDir, file), 'utf8'));
  }
  // The worker role is NOLOGIN in production; tests give it a password so the
  // worker path runs under the same least-privilege role, not the owner.
  await admin.query(`ALTER ROLE restorepoint_worker LOGIN PASSWORD 'itest-fake-worker-password'`);
  await admin.end();

  // Source database with enough incompressible data to force multipart upload.
  const sourceAuth = { user: 'sourceadmin', password: 'itest-fake-source-password' };
  const sourceAdmin = new Client(platformAuthWith(sourceAuth, SOURCE_PORT, 'postgres'));
  await sourceAdmin.connect();
  await sourceAdmin.query('CREATE DATABASE appdb');
  await sourceAdmin.end();
  const sourceDb = new Client(platformAuthWith(sourceAuth, SOURCE_PORT, 'appdb'));
  await sourceDb.connect();
  await sourceDb.query('CREATE TABLE big_table (id serial PRIMARY KEY, payload text)');
  await sourceDb.query(
    `INSERT INTO big_table (payload) SELECT md5(random()::text) FROM generate_series(1, 800000)`,
  );
  const sourceVersion = await sourceDb.query('SHOW server_version');
  const serverMajor = Number(String(sourceVersion.rows[0].server_version).split('.')[0]);
  await sourceDb.end();

  const dumpMajor = toolMajor(PG_DUMP_BIN);
  const dumpToolAvailable = dumpMajor !== null && dumpMajor >= serverMajor;

  // Worker connects as restorepoint_worker, exercising the Phase 4 grants.
  const workerAuth = { user: 'restorepoint_worker', password: 'itest-fake-worker-password' };
  const workerUrl = `postgresql://${workerAuth.user}:${workerAuth.password}@localhost:${PLATFORM_PORT}/postgres`;
  const prisma: PrismaClient = createPrismaClient(workerUrl);

  const env = loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'integration-test-secret-integration-test-secret',
    DATABASE_URL: workerUrl,
    AWS_DRIVER: 'fake',
    // The source database in this suite is the embedded server on localhost.
    ALLOW_PRIVATE_DATABASE_HOSTS: 'true',
    PG_DUMP_BIN,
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
  const deps: BackupWorkerDeps = {
    prisma,
    artifactStore,
    secretStore,
    keyManager,
    backupQueue,
    env,
    log: () => undefined,
  };

  // Seed an organisation, user and database instance.
  const orgId = randomUUID();
  const userId = randomUUID();
  const instanceId = randomUUID();
  const secretRef = await secretStore.putDatabaseCredentials(
    'test/creds',
    'itest-fake-source-password',
  );
  const platformPrisma = createPrismaClient(platformUrl);
  await platformPrisma.organisation.create({
    data: { id: orgId, name: 'Test Org', slug: 'test-org' },
  });
  await platformPrisma.user.create({
    data: { id: userId, email: 'owner@test.dev', name: 'Owner', passwordHash: 'x' },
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

  const enqueueBackup = async (key: string, traceparent?: string): Promise<string> => {
    const jobId = randomUUID();
    await platformPrisma.$transaction(async (tx) => {
      await tx.backupJob.create({
        data: {
          id: jobId,
          organisationId: orgId,
          databaseInstanceId: instanceId,
          trigger: 'MANUAL',
          idempotencyKey: key,
        },
      });
      await tx.outboxEvent.create({
        data: {
          organisationId: orgId,
          eventType: 'BACKUP_REQUESTED',
          payload: { backupJobId: jobId },
          traceparent: traceparent ?? null,
        },
      });
    });
    return jobId;
  };

  // --- 1. Duplicate enqueue produces one queued message ---------------------
  const jobId1 = await enqueueBackup(`manual:${instanceId}:dup-check`);
  // Second insert with the same key is rejected by the unique constraint;
  // the API maps that to returning the existing job.
  let duplicateRejected = false;
  try {
    await platformPrisma.backupJob.create({
      data: {
        organisationId: orgId,
        databaseInstanceId: instanceId,
        trigger: 'MANUAL',
        idempotencyKey: `manual:${instanceId}:dup-check`,
      },
    });
  } catch {
    duplicateRejected = true;
  }
  check('duplicate idempotency key rejected by unique constraint', duplicateRejected);

  await publishPendingOutboxEvents({
    prisma,
    backupQueue,
    verificationQueue,
    log: () => undefined,
  });
  check('dispatcher published exactly one message', backupQueue.pendingCount() === 1);
  const outboxRow = await platformPrisma.outboxEvent.findFirst({
    where: { eventType: 'BACKUP_REQUESTED' },
  });
  check('outbox row stamped published', outboxRow?.publishedAt !== null);

  // --- 1a. A leased row is skipped until its lease lapses -------------------
  const baseline = backupQueue.pendingCount();
  const jobIdLeased = await enqueueBackup(`manual:${instanceId}:outbox-lease`);
  const leasedRow = await platformPrisma.outboxEvent.findFirstOrThrow({
    where: { publishedAt: null, payload: { path: ['backupJobId'], equals: jobIdLeased } },
  });
  await platformPrisma.outboxEvent.update({
    where: { id: leasedRow.id },
    data: { claimedAt: new Date(), attempts: { increment: 1 } },
  });
  await publishPendingOutboxEvents({
    prisma,
    backupQueue,
    verificationQueue,
    log: () => undefined,
  });
  check('a row under a live lease is not published', backupQueue.pendingCount() === baseline);
  await publishPendingOutboxEvents(
    { prisma, backupQueue, verificationQueue, log: () => undefined },
    { leaseMs: 0 },
  );
  check('an expired lease is picked up', backupQueue.pendingCount() === baseline + 1);
  // Clean up so the rest of the suite sees exactly one queued job.
  for (const message of await backupQueue.receive(10, 0)) {
    if (message.payload.backupJobId !== jobId1) await backupQueue.delete(message.receiptHandle);
  }
  backupQueue.makeAllVisible();
  await platformPrisma.outboxEvent.delete({ where: { id: leasedRow.id } });

  await platformPrisma.backupJob.delete({ where: { id: jobIdLeased } });

  // --- 1b. A queue failure must never mark a row published ------------------
  // This is the crash window that used to lose jobs: stamp first, publish
  // second, and a failure between them leaves nothing on the queue and nothing
  // looking for it. The dispatcher now publishes first, so a send failure
  // leaves the row pending for the next poll.
  const jobIdUnpublished = await enqueueBackup(`manual:${instanceId}:outbox-failure`);
  const brokenQueue = new FakeJobQueue<BackupRequestedMessage>(50);
  brokenQueue.send = async () => {
    throw new Error('sqs unavailable (test)');
  };
  let publishThrew = false;
  try {
    await publishPendingOutboxEvents({
      prisma,
      backupQueue: brokenQueue,
      verificationQueue,
      log: () => undefined,
    });
  } catch {
    publishThrew = true;
  }
  check('dispatcher propagates a send failure', publishThrew);
  const unpublishedRow = await platformPrisma.outboxEvent.findFirst({
    where: { eventType: 'BACKUP_REQUESTED', publishedAt: null },
  });
  check(
    'a failed publish leaves the row unpublished for the next poll',
    unpublishedRow !== null,
    `payload=${JSON.stringify(unpublishedRow?.payload ?? null)}`,
  );
  check('a failed publish enqueues nothing', backupQueue.pendingCount() === 1);
  await publishPendingOutboxEvents({
    prisma,
    backupQueue,
    verificationQueue,
    log: () => undefined,
  });
  check('the next poll publishes the row', backupQueue.pendingCount() === 2);
  // Remove the extra message and row so the rest of the suite sees one job.
  for (const message of await backupQueue.receive(5, 0)) {
    if (message.payload.backupJobId !== jobId1) await backupQueue.delete(message.receiptHandle);
  }
  // Receiving the first job's message made it invisible; put it back so the
  // next section can claim it as usual.
  backupQueue.makeAllVisible();
  if (unpublishedRow !== null) {
    await platformPrisma.outboxEvent.delete({ where: { id: unpublishedRow.id } });
  }
  await platformPrisma.backupJob.delete({ where: { id: jobIdUnpublished } });

  if (!dumpToolAvailable) {
    skip(
      'end-to-end dump suite',
      `no pg_dump >= server major ${serverMajor} (PG_DUMP_BIN=${PG_DUMP_BIN} reports ${dumpMajor}); run with a matching pg_dump`,
    );
  } else {
    // --- 2. Happy path: claim, pre-flight, dump, upload, commit --------------
    const messages = await backupQueue.receive(1, 0);
    const outcome = await runBackupJob(deps, messages[0]);
    check('backup job completes', outcome === 'completed', outcome);

    const job = await platformPrisma.backupJob.findUnique({
      where: { id: jobId1 },
      include: { artifact: true },
    });
    check('job status VERIFYING after commit', job?.status === 'VERIFYING', String(job?.status));
    check('artifact row committed', job?.artifact !== null);
    const artifact = job?.artifact;
    if (artifact) {
      const multipartFloor = 8 * 1024 * 1024;
      check(
        'dump exercised the multipart path (>= 8 MiB)',
        Number(artifact.sizeBytes) >= multipartFloor,
        `${artifact.sizeBytes} bytes`,
      );
      check('sha256 recorded', /^[0-9a-f]{64}$/.test(artifact.sha256));

      // Re-read the stored bytes and validate them two ways: checksum and
      // pg_restore --list, the same listing check the verification worker runs.
      const stream = await artifactStore.openReadStream({
        bucket: artifact.s3Bucket,
        key: artifact.s3Key,
        versionId: artifact.s3VersionId,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const { createHash } = await import('node:crypto');
      const recomputed = createHash('sha256').update(bytes).digest('hex');
      check('re-read checksum matches', recomputed === artifact.sha256);
      const dumpPath = '/tmp/rp-integration-dump.dump';
      writeFileSync(dumpPath, bytes);
      const listing = execFileSync(PG_RESTORE_BIN, ['--list', dumpPath], { encoding: 'utf8' });
      check('pg_restore --list reads the archive', listing.includes('big_table'));

      // ADR 0006 wiring: the upload carried the organisation id as its
      // SSE-KMS encryption context, and the org has a grant on the platform key.
      const encryption = artifactStore.getEncryption(artifact.s3Key);
      check(
        'encryption context carries the organisation id',
        encryption?.encryptionContext?.organisation_id === orgId,
        JSON.stringify(encryption?.encryptionContext),
      );
      check(
        'organisation grant ensured on the platform key',
        keyManager.grantedOrganisations().includes(orgId),
      );
      check(
        'artifact records its kms key',
        typeof artifact.kmsKeyId === 'string' && artifact.kmsKeyId.length > 0,
      );
    }

    const verificationEvent = await platformPrisma.outboxEvent.findFirst({
      where: { eventType: 'VERIFICATION_REQUESTED' },
    });
    check('verification enqueued via outbox', verificationEvent !== null);
    const completedAudit = await platformPrisma.auditEvent.findFirst({
      where: { action: 'BACKUP_COMPLETED', resourceId: jobId1 },
    });
    check('BACKUP_COMPLETED audit row written', completedAudit !== null);

    // --- 3. Duplicate claim: a second message for the same job is dropped ----
    const dupOutcome = await runBackupJob(deps, {
      receiptHandle: 'dup',
      payload: { backupJobId: jobId1 },
      approximateReceiveCount: 2,
    });
    check('duplicate message not claimed', dupOutcome === 'not-claimed', dupOutcome);

    // --- 4. Crash re-drive: stale heartbeat recovered, job re-runs -----------
    const jobId2 = await enqueueBackup(`manual:${instanceId}:crash-redrive`);
    // Simulate a worker that claimed the job and died mid-dump.
    await platformPrisma.backupJob.update({
      where: { id: jobId2 },
      data: {
        status: 'UPLOADING',
        startedAt: new Date(),
        heartbeatAt: new Date(Date.now() - 60_000),
        attempt: 1,
      },
    });
    const recovered = await recoverStaleJobs(prisma, 1_000, () => undefined);
    check('stale job recovered', recovered === 1, String(recovered));
    const recoveredJob = await platformPrisma.backupJob.findUnique({ where: { id: jobId2 } });
    check(
      'recovered job re-queued',
      recoveredJob?.status === 'QUEUED',
      String(recoveredJob?.status),
    );
    check('recovered job marked WORKER_LOST', recoveredJob?.failureCategory === 'WORKER_LOST');
    const redriveOutcome = await runBackupJob(deps, {
      receiptHandle: 'redrive',
      payload: { backupJobId: jobId2 },
      approximateReceiveCount: 2,
    });
    check('re-driven job completes', redriveOutcome === 'completed', redriveOutcome);
    const redriven = await platformPrisma.backupJob.findUnique({
      where: { id: jobId2 },
      include: { artifact: true },
    });
    check('re-driven job has artifact', redriven?.artifact !== null);
    check('re-driven job VERIFYING', redriven?.status === 'VERIFYING', String(redriven?.status));
    check(
      'attempt counter survived the crash',
      redriven?.attempt === 2,
      `attempt=${redriven?.attempt}`,
    );
  }

  // --- 5. Unreachable source: retry with backoff, then exhausted ------------
  const deadInstanceId = randomUUID();
  await platformPrisma.databaseInstance.create({
    data: {
      id: deadInstanceId,
      organisationId: orgId,
      name: 'dead-db',
      host: 'localhost',
      port: 55999, // nothing listens here
      databaseName: 'appdb',
      username: 'sourceadmin',
      credentialSecretRef: secretRef,
      sslMode: 'disable',
      environmentTag: 'production',
      status: 'ACTIVE',
    },
  });
  const deadJobId = randomUUID();
  await platformPrisma.backupJob.create({
    data: {
      id: deadJobId,
      organisationId: orgId,
      databaseInstanceId: deadInstanceId,
      trigger: 'MANUAL',
      idempotencyKey: `manual:${deadInstanceId}:dead`,
      maxAttempts: 3,
    },
  });

  const outcomes: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    outcomes.push(
      await runBackupJob(deps, {
        receiptHandle: `dead-${i}`,
        payload: { backupJobId: deadJobId },
        approximateReceiveCount: i + 1,
      }),
    );
  }
  check(
    'unreachable source retries twice then exhausts',
    outcomes.join(',') === 'retry-scheduled,retry-scheduled,failed-exhausted',
    outcomes.join(','),
  );
  const deadJob = await platformPrisma.backupJob.findUnique({ where: { id: deadJobId } });
  check('exhausted job FAILED', deadJob?.status === 'FAILED', String(deadJob?.status));
  check(
    'failure category SOURCE_UNREACHABLE',
    deadJob?.failureCategory === 'SOURCE_UNREACHABLE',
    String(deadJob?.failureCategory),
  );
  check('attempts recorded', deadJob?.attempt === 3, `attempt=${deadJob?.attempt}`);

  // --- 6. Bad credentials: permanent failure, no retry -----------------------
  const badSecret = await secretStore.putDatabaseCredentials(
    'test/bad-creds',
    'itest-wrong-password',
  );
  const badInstanceId = randomUUID();
  await platformPrisma.databaseInstance.create({
    data: {
      id: badInstanceId,
      organisationId: orgId,
      name: 'bad-creds-db',
      host: 'localhost',
      port: SOURCE_PORT,
      databaseName: 'appdb',
      username: 'sourceadmin',
      credentialSecretRef: badSecret,
      sslMode: 'disable',
      environmentTag: 'production',
      status: 'ACTIVE',
    },
  });
  const badJobId = randomUUID();
  await platformPrisma.backupJob.create({
    data: {
      id: badJobId,
      organisationId: orgId,
      databaseInstanceId: badInstanceId,
      trigger: 'MANUAL',
      idempotencyKey: `manual:${badInstanceId}:bad`,
    },
  });
  const badOutcome = await runBackupJob(deps, {
    receiptHandle: 'bad-0',
    payload: { backupJobId: badJobId },
    approximateReceiveCount: 1,
  });
  check('bad credentials fail permanently', badOutcome === 'failed-permanent', badOutcome);
  const badJob = await platformPrisma.backupJob.findUnique({ where: { id: badJobId } });
  check(
    'failure category SOURCE_AUTH_FAILED',
    badJob?.failureCategory === 'SOURCE_AUTH_FAILED',
    String(badJob?.failureCategory),
  );

  // --- 7. Missing database: permanent failure --------------------------------
  const missingInstanceId = randomUUID();
  await platformPrisma.databaseInstance.create({
    data: {
      id: missingInstanceId,
      organisationId: orgId,
      name: 'missing-db',
      host: 'localhost',
      port: SOURCE_PORT,
      databaseName: 'does_not_exist',
      username: 'sourceadmin',
      credentialSecretRef: secretRef,
      sslMode: 'disable',
      environmentTag: 'production',
      status: 'ACTIVE',
    },
  });
  const missingJobId = randomUUID();
  await platformPrisma.backupJob.create({
    data: {
      id: missingJobId,
      organisationId: orgId,
      databaseInstanceId: missingInstanceId,
      trigger: 'MANUAL',
      idempotencyKey: `manual:${missingInstanceId}:missing`,
    },
  });
  const missingOutcome = await runBackupJob(deps, {
    receiptHandle: 'missing-0',
    payload: { backupJobId: missingJobId },
    approximateReceiveCount: 1,
  });
  check(
    'missing database fails permanently',
    missingOutcome === 'failed-permanent',
    missingOutcome,
  );
  const missingJob = await platformPrisma.backupJob.findUnique({ where: { id: missingJobId } });
  check(
    'failure category DUMP_ERROR',
    missingJob?.failureCategory === 'DUMP_ERROR',
    String(missingJob?.failureCategory),
  );

  // --- 1b. The trace of the request travels with the message ----------------
  // The API records the traceparent of the request that asked for a backup on
  // the outbox row; the dispatcher has to carry it to the queue message, or the
  // worker cannot log its lines under the same trace as the request.
  const traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
  const tracedJobId = await enqueueBackup(`manual:${instanceId}:traced`, traceparent);
  await publishPendingOutboxEvents({
    prisma,
    backupQueue,
    verificationQueue,
    log: () => undefined,
  });
  const tracedMessages = await backupQueue.receive(10, 0);
  const tracedMessage = tracedMessages.find(
    (message) => (message.payload as { backupJobId?: string }).backupJobId === tracedJobId,
  );
  check(
    'the queue message carries the trace of the request',
    tracedMessage?.traceparent === traceparent,
    String(tracedMessage?.traceparent),
  );
  const tracedRow = await platformPrisma.outboxEvent.findFirst({
    where: { payload: { path: ['backupJobId'], equals: tracedJobId } },
  });
  check('the outbox row carries the same trace', tracedRow?.traceparent === traceparent);
  for (const message of tracedMessages) {
    await backupQueue.delete(message.receiptHandle);
  }
  await platformPrisma.outboxEvent.deleteMany({
    where: { payload: { path: ['backupJobId'], equals: tracedJobId } },
  });
  await platformPrisma.backupJob.delete({ where: { id: tracedJobId } });

  // --- The recovery-point signal counts only artifacts that still exist -----
  // The suite has one verified artifact at this point, so the newest recovery
  // point is minutes old. The check that matters is the shape: a number, from
  // the database, with the expired artifacts excluded by the query.
  const healthLines: string[] = [];
  const healthLog = createLogger({
    service: 'worker',
    level: 'debug',
    sink: (line) => healthLines.push(line),
  });
  await emitHealthSignals({ prisma, log: healthLog });
  const recoveryMetric = healthLines
    .map((line) => JSON.parse(line))
    .find((line) => line.event === 'metric' && line.RecoveryPointMaxAgeSeconds !== undefined);
  check('recovery-point age is reported', recoveryMetric !== undefined);
  check(
    'recovery-point age is a real number of seconds',
    typeof recoveryMetric?.RecoveryPointMaxAgeSeconds === 'number' &&
      recoveryMetric.RecoveryPointMaxAgeSeconds >= 0,
    String(recoveryMetric?.RecoveryPointMaxAgeSeconds),
  );
  const rtoMetric = healthLines
    .map((line) => JSON.parse(line))
    .find((line) => line.event === 'metric' && line.RestoreRtoBreachCount !== undefined);
  check('restore-target breaches are reported', rtoMetric?.RestoreRtoBreachCount === 0);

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
