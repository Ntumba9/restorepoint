import { setInterval as setIntervalTimer, clearInterval as clearIntervalTimer } from 'node:timers';
import { Client } from 'pg';
import type { PrismaClient, Prisma } from '@restorepoint/database';
import {
  buildTargetSsl,
  loadTargetCa,
  resolveTargetHost,
  writeAuditEvent,
} from '@restorepoint/database';
import type { Env } from '@restorepoint/config';
import {
  buildArtifactKey,
  type ArtifactStore,
  type JobQueue,
  type KeyManager,
  type QueueMessage,
  type SecretStore,
} from '@restorepoint/aws';
import { retentionHorizonMs } from '../retention/selection.js';
import { classifyFailure, retryBackoffMs, type FailureCategory } from './failures.js';
import { pgDumpMajorVersion, streamPgDump } from './pgdump.js';
import { tripAfterFirstChunk, type FaultInjector } from '../faults.js';
import type { BackupRequestedMessage } from '../aws.js';

export interface BackupWorkerDeps {
  prisma: PrismaClient;
  artifactStore: ArtifactStore;
  secretStore: SecretStore;
  keyManager: KeyManager;
  backupQueue: JobQueue<BackupRequestedMessage>;
  env: Env;
  log: (event: string, fields: Record<string, unknown>) => void;
  /**
   * Optional failure injection. Absent in production: the worker built by
   * main.ts never supplies one, and every checkpoint below then costs a map
   * lookup and returns.
   */
  faults?: FaultInjector;
}

export interface PreflightResult {
  engineVersion: string;
  sizeEstimateBytes: number;
  /** Address the pre-flight connected to. The dump reuses it so both stages
   * reach the same host even if DNS changes in between. */
  address: string;
}

export type RunOutcome =
  'not-claimed' | 'completed' | 'retry-scheduled' | 'failed-permanent' | 'failed-exhausted';

/**
 * Pre-flight: fetch credentials into memory, prove connectivity, capture the
 * engine version and a size estimate. No credentials touch the platform
 * database or logs - only the Secrets Manager ARN is stored, at registration.
 */
export async function preflight(
  deps: BackupWorkerDeps,
  instance: {
    id: string;
    host: string;
    port: number;
    databaseName: string;
    username: string;
    sslMode: string;
    credentialSecretRef: string;
  },
): Promise<PreflightResult> {
  const pinned = await resolveTargetHost(instance.host, {
    allowPrivate: deps.env.ALLOW_PRIVATE_DATABASE_HOSTS,
  });
  const password = await deps.secretStore.getDatabaseCredentials(instance.credentialSecretRef);
  const client = new Client({
    host: pinned.address,
    port: instance.port,
    user: instance.username,
    password,
    database: instance.databaseName,
    ssl: buildTargetSsl(instance.sslMode, loadTargetCa(deps.env.TARGET_CA_PEM_PATH), instance.host),
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    await client.query('SELECT 1');
    const version = await client.query('SHOW server_version');
    const size = await client.query<{ size: string }>(
      'SELECT pg_database_size(current_database()) AS size',
    );
    const engineVersion = String(version.rows[0]?.server_version ?? 'unknown');
    // pg_dump refuses to run against a newer server major version; catch that
    // here so the failure is attributed to tooling, not the source.
    const serverMajor = Number(engineVersion.split('.')[0]);
    const dumpMajor = await pgDumpMajorVersion(deps.env.PG_DUMP_BIN);
    if (Number.isFinite(serverMajor) && dumpMajor < serverMajor) {
      const error = new Error(
        `pg_dump ${dumpMajor} cannot dump server ${engineVersion}; install a matching major version`,
      );
      error.name = 'PgDumpVersionMismatch';
      throw error;
    }
    return {
      engineVersion,
      sizeEstimateBytes: Number(size.rows[0]?.size ?? 0),
      address: pinned.address,
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

function startHeartbeat(
  deps: BackupWorkerDeps,
  jobId: string,
  message: QueueMessage<BackupRequestedMessage>,
): () => void {
  // Each tick pushes the message's visibility timeout out again. Without this
  // a dump that runs longer than the queue's visibility timeout is redelivered
  // and a second worker starts the same job while the first is still writing.
  const extendMs = Math.max(60_000, deps.env.BACKUP_HEARTBEAT_INTERVAL_MS * 3);
  const timer = setIntervalTimer(() => {
    deps.prisma.backupJob
      .update({ where: { id: jobId }, data: { heartbeatAt: new Date() } })
      .catch((error: unknown) => deps.log('heartbeat_failed', { jobId, error: String(error) }));
    deps.backupQueue
      .changeVisibility?.(message.receiptHandle, extendMs)
      .catch((error: unknown) =>
        deps.log('visibility_extend_failed', { jobId, error: String(error) }),
      );
  }, deps.env.BACKUP_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  return () => clearIntervalTimer(timer);
}

async function markRetry(
  deps: BackupWorkerDeps,
  jobId: string,
  category: FailureCategory,
  detail: string,
  backoffMs: number,
): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    await tx.backupJob.update({
      where: { id: jobId },
      data: { status: 'QUEUED', failureCategory: category, failureDetail: detail },
    });
    await writeAuditEvent(tx, {
      actorType: 'SYSTEM',
      action: 'BACKUP_RETRY_SCHEDULED',
      resourceType: 'backup_job',
      resourceId: jobId,
      metadata: { category, backoffMs } as Prisma.InputJsonValue,
    });
  });
}

async function markFailed(
  deps: BackupWorkerDeps,
  jobId: string,
  category: FailureCategory,
  detail: string,
): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    await tx.backupJob.update({
      where: { id: jobId },
      data: {
        status: 'FAILED',
        failureCategory: category,
        failureDetail: detail,
        completedAt: new Date(),
      },
    });
    await writeAuditEvent(tx, {
      actorType: 'SYSTEM',
      action: 'BACKUP_FAILED',
      resourceType: 'backup_job',
      resourceId: jobId,
      metadata: { category } as Prisma.InputJsonValue,
    });
  });
}

/**
 * Runs one claimed-or-claimable backup job through the full lifecycle:
 * claim, pre-flight, streaming pg_dump, multipart upload, artifact commit.
 * The claim is a conditional QUEUED -> RUNNING transition, so two workers
 * racing the same message cannot both run it; the loser sees count 0.
 */
export async function runBackupJob(
  deps: BackupWorkerDeps,
  message: QueueMessage<BackupRequestedMessage>,
): Promise<RunOutcome> {
  const jobId = message.payload.backupJobId;
  const claimed = await deps.prisma.backupJob.updateMany({
    where: { id: jobId, status: 'QUEUED' },
    data: {
      status: 'RUNNING',
      startedAt: new Date(),
      heartbeatAt: new Date(),
      attempt: { increment: 1 },
    },
  });
  if (claimed.count === 0) {
    // Already claimed or terminal: the message is a duplicate, drop it.
    await deps.backupQueue.delete(message.receiptHandle);
    return 'not-claimed';
  }

  const stopHeartbeat = startHeartbeat(deps, jobId, message);
  // Hard deadline for the dump and its upload. Without one a wedged pg_dump
  // holds the worker until the queue redelivers the job, and the artifact
  // upload is left half-written.
  const dumpAbort = new AbortController();
  const dumpDeadline = setTimeout(() => {
    deps.log('dump_deadline_reached', {
      jobId,
      minutes: deps.env.BACKUP_JOB_TIMEOUT_MINUTES,
    });
    dumpAbort.abort();
  }, deps.env.BACKUP_JOB_TIMEOUT_MINUTES * 60_000);
  dumpDeadline.unref?.();
  try {
    const job = await deps.prisma.backupJob.findUniqueOrThrow({
      where: { id: jobId },
      include: { databaseInstance: true },
    });
    const instance = job.databaseInstance;

    await deps.faults?.trip('source.connect', { jobId });
    const pre = await preflight(deps, instance);
    await deps.faults?.trip('job.transition', { jobId, to: 'UPLOADING' });
    await deps.prisma.$transaction(async (tx) => {
      await tx.backupJob.update({ where: { id: jobId }, data: { status: 'UPLOADING' } });
      await tx.databaseInstance.update({
        where: { id: instance.id },
        data: { status: 'ACTIVE', lastConnectionCheckAt: new Date(), lastConnectionError: null },
      });
    });

    const key = buildArtifactKey({
      organisationId: job.organisationId,
      databaseInstanceId: instance.id,
      backupJobId: job.id,
    });
    // ADR 0006: one platform CMK, per-organisation grant, organisation id in
    // the encryption context so grants cannot decrypt cross-org objects.
    const kmsKeyArn = await deps.keyManager.ensureOrgDataKey(job.organisationId);
    deps.log('dump_started', { jobId, key, sizeEstimateBytes: pre.sizeEstimateBytes });
    await deps.faults?.trip('s3.upload', { jobId, key });
    await deps.faults?.trip('dump.exec', { jobId, key });
    const upload = await deps.artifactStore.uploadStream({
      key,
      organisationId: job.organisationId,
      kmsKeyArn: deps.env.AWS_DRIVER === 'aws' ? kmsKeyArn : undefined,
      encryptionContext: { organisation_id: job.organisationId },
      body: tripAfterFirstChunk(
        streamPgDump(
          deps.env.PG_DUMP_BIN,
          {
            host: instance.host,
            port: instance.port,
            username: instance.username,
            password: await deps.secretStore.getDatabaseCredentials(instance.credentialSecretRef),
            databaseName: instance.databaseName,
            sslMode: instance.sslMode,
            caPath: deps.env.TARGET_CA_PEM_PATH,
            address: pre.address,
          },
          {
            signal: dumpAbort.signal,
            killGraceMs: deps.env.BACKUP_CHILD_KILL_GRACE_MS,
            onSpawn: (pid) => deps.log('dump_spawned', { jobId, pid }),
          },
        ),
        deps.faults,
        'dump.stream',
        { jobId },
      ),
    });
    clearTimeout(dumpDeadline);

    // Stop the heartbeat before the handoff. The commit below clears the lease
    // so verification can claim the job; a tick landing after that clear would
    // leave the job VERIFYING with a fresh heartbeat and verification would
    // refuse to claim it until the lease went stale.
    stopHeartbeat();

    // Artifact commit: artifact row, job status, audit row and the
    // verification request land in one transaction, so a crash here can only
    // ever re-drive the whole job (idempotency key), never half-commit it.
    await deps.faults?.trip('artifact.commit', { jobId, key, sizeBytes: upload.sizeBytes });
    await deps.prisma.$transaction(async (tx) => {
      // expires_at is the upper bound the restore API enforces: an artifact is
      // never restorable past it. Retention can retire the artifact earlier than
      // this bound, never later, so the two cannot contradict each other.
      const policy = job.scheduleId
        ? (
            await tx.backupSchedule.findUnique({
              where: { id: job.scheduleId },
              select: {
                retentionPolicy: {
                  select: { keepDaily: true, keepWeekly: true, keepMonthly: true },
                },
              },
            })
          )?.retentionPolicy
        : null;
      await tx.backupArtifact.create({
        data: {
          backupJobId: job.id,
          expiresAt: policy ? new Date(Date.now() + retentionHorizonMs(policy)) : null,
          s3Bucket: upload.artifact.bucket,
          s3Key: upload.artifact.key,
          s3VersionId: upload.artifact.versionId || 'unversioned',
          kmsKeyId:
            deps.env.AWS_DRIVER === 'aws'
              ? (deps.env.BACKUP_KMS_KEY_ARN ?? 'none')
              : 'local-dev-no-kms',
          sizeBytes: BigInt(upload.sizeBytes),
          sha256: upload.sha256,
          engineVersion: pre.engineVersion,
          uploadedAt: new Date(),
        },
      });
      await tx.backupJob.update({
        where: { id: jobId },
        data: {
          status: 'VERIFYING',
          completedAt: new Date(),
          failureCategory: null,
          failureDetail: null,
          // Release the backup worker's heartbeat lease. Verification claims
          // the job by taking a fresh lease, so a heartbeat left behind here
          // would make the job unclaimable until it went stale.
          heartbeatAt: null,
        },
      });
      await deps.faults?.trip('verification.dispatch', { jobId });
      await tx.outboxEvent.create({
        data: {
          organisationId: job.organisationId,
          eventType: 'VERIFICATION_REQUESTED',
          payload: { backupJobId: jobId },
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'SYSTEM',
        action: 'BACKUP_COMPLETED',
        resourceType: 'backup_job',
        resourceId: jobId,
        metadata: {
          sizeBytes: upload.sizeBytes,
          sha256: upload.sha256,
          engineVersion: pre.engineVersion,
        } as Prisma.InputJsonValue,
        organisationId: job.organisationId,
      });
    });

    await deps.faults?.trip('queue.ack', { jobId, key });
    await deps.backupQueue.delete(message.receiptHandle);
    deps.log('backup_completed', { jobId, sizeBytes: upload.sizeBytes, sha256: upload.sha256 });
    return 'completed';
  } catch (error) {
    clearTimeout(dumpDeadline);
    // Stop the heartbeat before the message is handed back: a tick landing
    // after the retry backoff would push the visibility timeout out to the
    // heartbeat extension and delay the retry far past its schedule.
    stopHeartbeat();
    const failure = classifyFailure(error);
    const job = await deps.prisma.backupJob.findUnique({ where: { id: jobId } });
    const attempt = job?.attempt ?? 1;
    if (!failure.retryable) {
      await markFailed(deps, jobId, failure.category, failure.detail);
      await deps.backupQueue.delete(message.receiptHandle);
      deps.log('backup_failed_permanent', { jobId, category: failure.category });
      return 'failed-permanent';
    }
    if (attempt >= (job?.maxAttempts ?? 3)) {
      await markFailed(deps, jobId, failure.category, failure.detail);
      await deps.backupQueue.delete(message.receiptHandle);
      deps.log('backup_failed_exhausted', { jobId, category: failure.category, attempt });
      return 'failed-exhausted';
    }
    const backoff = retryBackoffMs(deps.env.BACKUP_RETRY_BASE_MS, attempt);
    await markRetry(deps, jobId, failure.category, failure.detail, backoff);
    // The message stays on the queue and becomes visible again after the
    // backoff window; re-claiming increments the attempt counter.
    if (deps.backupQueue.changeVisibility) {
      await deps.backupQueue.changeVisibility(message.receiptHandle, backoff);
    }
    deps.log('backup_retry_scheduled', {
      jobId,
      category: failure.category,
      attempt,
      backoffMs: backoff,
    });
    return 'retry-scheduled';
  } finally {
    stopHeartbeat();
  }
}
