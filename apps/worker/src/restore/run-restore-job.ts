import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setInterval as setIntervalTimer, clearInterval as clearIntervalTimer } from 'node:timers';
import type { Prisma, PrismaClient } from '@restorepoint/database';
import {
  loadTargetCa,
  resolveTargetHost,
  TargetHostRejected,
  writeAuditEvent,
} from '@restorepoint/database';
import type { Env } from '@restorepoint/config';
import type { ArtifactStore, JobQueue, QueueMessage, SecretStore } from '@restorepoint/aws';
import { listArchive } from '../verification/pgrestore.js';
import { restoreArchive } from './pgrestore-run.js';
import { runPostRestoreChecks, parseArchiveToc, type PostRestoreCheck } from './post-checks.js';
import { PostgresTargetProvisioner, type RestoreTarget, type TargetServer } from './target.js';
import {
  ArtifactMissing,
  ArtifactNotVerified,
  RestoreFailure,
  RestoreReadError,
  RestoreVerificationMismatch,
  SourceArtifactCorrupt,
  classifyRestoreFailure,
} from './failures.js';
import type { RestoreRequestedMessage } from '../aws.js';

export interface RestoreWorkerDeps {
  prisma: PrismaClient;
  artifactStore: ArtifactStore;
  secretStore: SecretStore;
  restoreQueue: JobQueue<RestoreRequestedMessage>;
  env: Env;
  log: (event: string, fields: Record<string, unknown>) => void;
}

export type RestoreOutcome = 'not-claimed' | 'ready' | 'failed' | 'retry-scheduled';

function startHeartbeat(
  deps: RestoreWorkerDeps,
  jobId: string,
  message: QueueMessage<RestoreRequestedMessage>,
): () => void {
  // Extends the visibility timeout with each heartbeat so a restore that
  // outlives the queue's timeout is not redelivered to a second worker.
  const extendMs = Math.max(60_000, deps.env.BACKUP_HEARTBEAT_INTERVAL_MS * 3);
  const timer = setIntervalTimer(() => {
    deps.prisma.restoreJob
      .update({ where: { id: jobId }, data: { heartbeatAt: new Date() } })
      .catch((error: unknown) =>
        deps.log('restore_heartbeat_failed', { jobId, error: String(error) }),
      );
    deps.restoreQueue
      .changeVisibility?.(message.receiptHandle, extendMs)
      .catch((error: unknown) =>
        deps.log('restore_visibility_extend_failed', { jobId, error: String(error) }),
      );
  }, deps.env.BACKUP_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  return () => clearIntervalTimer(timer);
}

async function recordCheck(
  deps: RestoreWorkerDeps,
  restoreJobId: string,
  check: PostRestoreCheck,
): Promise<void> {
  await deps.prisma.restoreCheck.create({
    data: {
      restoreJobId,
      method: check.method,
      status: check.passed ? 'PASSED' : 'FAILED',
      report: check.report as Prisma.InputJsonValue,
      finishedAt: new Date(),
    },
  });
}

/**
 * Streams the artifact to a local temp file, computing its SHA-256 on the way.
 * One read of the object serves the pre-restore checksum and the restore
 * itself; the file is removed when the job finishes either way.
 */
async function fetchArtifact(
  deps: RestoreWorkerDeps,
  ref: { bucket: string; key: string; versionId: string },
  filePath: string,
): Promise<{ sha256: string; bytes: number }> {
  let stream: AsyncIterable<Uint8Array>;
  try {
    stream = await deps.artifactStore.openReadStream(ref);
  } catch (error) {
    throw new RestoreReadError(
      `could not open ${ref.key}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const hash = createHash('sha256');
  const out = createWriteStream(filePath);
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.from(chunk);
      hash.update(buf);
      bytes += buf.length;
      if (!out.write(buf)) await once(out, 'drain');
    }
    await new Promise<void>((resolve) => out.end(resolve));
  } catch (error) {
    out.destroy();
    throw new RestoreReadError(
      `read of ${ref.key} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Executes one approved restore: provision an isolated target, re-verify the
 * artifact before a single byte lands, restore, verify the result, and record
 * RTO. Only READY means a restore happened; every other exit leaves the target
 * dropped (or preserved deliberately on a verification mismatch) and the
 * failure categorised on the job.
 */
export async function runRestore(
  deps: RestoreWorkerDeps,
  message: QueueMessage<RestoreRequestedMessage>,
): Promise<RestoreOutcome> {
  const jobId = message.payload.restoreJobId;

  // Atomic claim: APPROVED -> PROVISIONING. Two approvals, a duplicate message
  // or a second worker cannot run the same restore twice.
  const claimed = await deps.prisma.restoreJob.updateMany({
    where: { id: jobId, status: 'APPROVED' },
    data: {
      status: 'PROVISIONING',
      startedAt: new Date(),
      heartbeatAt: new Date(),
      attempt: { increment: 1 },
    },
  });
  if (claimed.count === 0) {
    await deps.restoreQueue.delete(message.receiptHandle);
    return 'not-claimed';
  }

  const stopHeartbeat = startHeartbeat(deps, jobId, message);
  const tempDir = mkdtempSync(join(tmpdir(), 'rp-restore-'));
  const dumpPath = join(tempDir, 'artifact.dump');
  let provisioner: PostgresTargetProvisioner | null = null;
  let target: RestoreTarget | null = null;

  try {
    const job = await deps.prisma.restoreJob.findUniqueOrThrow({
      where: { id: jobId },
      include: { backupArtifact: { include: { backupJob: true } } },
    });
    const artifact = job.backupArtifact;
    if (artifact.backupJob.status !== 'VERIFIED') {
      throw new ArtifactNotVerified(
        `backup ${artifact.backupJobId} is ${artifact.backupJob.status}, not VERIFIED`,
      );
    }
    // Cheap pre-check before anything is provisioned: a deleted or expired
    // object must fail as ARTIFACT_MISSING, not as an ambiguous read error.
    const head = await deps.artifactStore.headObject({
      bucket: artifact.s3Bucket,
      key: artifact.s3Key,
      versionId: artifact.s3VersionId,
    });
    if (!head) {
      throw new ArtifactMissing(`artifact ${artifact.s3Key} is not in storage`);
    }

    const instance = await deps.prisma.databaseInstance.findUniqueOrThrow({
      where: { id: artifact.backupJob.databaseInstanceId },
    });
    const sourcePassword = await deps.secretStore.getDatabaseCredentials(
      instance.credentialSecretRef,
    );

    // Target server: a restore-only endpoint in production. Without one
    // configured the worker provisions on the source's server, which is the
    // documented dev/LocalStack behaviour and is recorded on the job.
    const usingDedicatedTarget = Boolean(deps.env.RESTORE_TARGET_HOST);
    const targetPassword = deps.env.RESTORE_TARGET_PASSWORD_SECRET_REF
      ? await deps.secretStore.getDatabaseCredentials(deps.env.RESTORE_TARGET_PASSWORD_SECRET_REF)
      : sourcePassword;
    const server: TargetServer = {
      host: deps.env.RESTORE_TARGET_HOST ?? instance.host,
      port: deps.env.RESTORE_TARGET_PORT ?? instance.port,
      username: deps.env.RESTORE_TARGET_USERNAME ?? instance.username,
      password: targetPassword,
      sslMode: instance.sslMode,
      maintenanceDatabase: deps.env.RESTORE_TARGET_MAINTENANCE_DB,
      caPem: loadTargetCa(deps.env.TARGET_CA_PEM_PATH),
    };
    // Same host policy as the API: a row that predates the policy is still
    // refused here, and a refusal is permanent rather than retried.
    try {
      const pinned = await resolveTargetHost(server.host, {
        allowPrivate: deps.env.ALLOW_PRIVATE_DATABASE_HOSTS,
      });
      server.address = pinned.address;
    } catch (error) {
      if (error instanceof TargetHostRejected) {
        throw new RestoreFailure('TARGET_UNAVAILABLE', error.message, false);
      }
      throw error;
    }
    provisioner = new PostgresTargetProvisioner(server);

    target = await provisioner.provision(jobId, deps.env.RESTORE_TARGET_PREFIX);
    await deps.prisma.restoreJob.update({
      where: { id: jobId },
      data: { targetDatabase: target.databaseName, status: 'VERIFYING_SOURCE' },
    });
    deps.log('restore_target_provisioned', {
      jobId,
      targetDatabase: target.databaseName,
      dedicatedTarget: usingDedicatedTarget,
    });

    // Pre-restore source verification: an artifact that degraded since it was
    // verified must never be restored.
    const fetched = await fetchArtifact(
      deps,
      { bucket: artifact.s3Bucket, key: artifact.s3Key, versionId: artifact.s3VersionId },
      dumpPath,
    );
    const checksumOk =
      fetched.sha256 === artifact.sha256 && fetched.bytes === Number(artifact.sizeBytes);
    await recordCheck(deps, jobId, {
      method: 'SOURCE_CHECKSUM',
      passed: checksumOk,
      report: {
        recorded: artifact.sha256,
        recomputed: fetched.sha256,
        bytesRead: fetched.bytes,
        recordedSize: Number(artifact.sizeBytes),
      },
    });
    if (!checksumOk) {
      throw new SourceArtifactCorrupt(
        `recorded ${artifact.sha256}/${Number(artifact.sizeBytes)}B, read ${fetched.sha256}/${fetched.bytes}B`,
      );
    }

    // The archive's table of contents drives the schema-integrity check.
    const listing = await listArchive(deps.env.PG_RESTORE_BIN, createReadStream(dumpPath));
    const toc = parseArchiveToc(listing.entries);

    await deps.prisma.restoreJob.update({ where: { id: jobId }, data: { status: 'RESTORING' } });
    const restoreResult = await restoreArchive(
      deps.env.PG_RESTORE_BIN,
      {
        host: server.host,
        port: server.port,
        username: server.username,
        password: server.password,
        databaseName: target.databaseName,
        sslMode: server.sslMode,
        caPath: deps.env.TARGET_CA_PEM_PATH,
        address: server.address,
      },
      createReadStream(dumpPath),
    );

    await deps.prisma.restoreJob.update({
      where: { id: jobId },
      data: { status: 'VERIFYING_RESTORE' },
    });
    const client = provisioner.connect(target);
    let checks: PostRestoreCheck[];
    try {
      await client.connect();
      checks = await runPostRestoreChecks(client, toc);
    } finally {
      await client.end().catch(() => undefined);
    }
    for (const check of checks) await recordCheck(deps, jobId, check);

    const failedChecks = checks.filter((check) => !check.passed).map((check) => check.method);
    if (failedChecks.length > 0) {
      throw new RestoreVerificationMismatch(`failed checks: ${failedChecks.join(', ')}`);
    }

    const readyAt = new Date();
    const approvedAt = job.approvedAt ?? job.requestedAt;
    const rtoActualMinutes = Math.max(
      0,
      Math.round((readyAt.getTime() - approvedAt.getTime()) / 60_000),
    );
    await deps.prisma.$transaction(async (tx) => {
      await tx.restoreJob.update({
        where: { id: jobId },
        data: {
          status: 'READY',
          readyAt,
          rtoActualMinutes,
          heartbeatAt: new Date(),
          failureCategory: null,
          failureDetail: null,
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'SYSTEM',
        action: 'RESTORE_READY',
        resourceType: 'restore_job',
        resourceId: jobId,
        organisationId: job.organisationId,
        metadata: {
          targetDatabase: target?.databaseName,
          rtoActualMinutes,
          rtoTargetMinutes: job.rtoTargetMinutes,
          checks: checks.map((check) => `${check.method}:${check.passed ? 'PASSED' : 'FAILED'}`),
          pgRestoreStderr: restoreResult.stderrTail.slice(-500),
        } as Prisma.InputJsonValue,
      });
    });

    await deps.restoreQueue.delete(message.receiptHandle);
    deps.log('restore_ready', {
      jobId,
      targetDatabase: target?.databaseName,
      rtoActualMinutes,
    });
    return 'ready';
  } catch (error) {
    // Stop the heartbeat before the message is handed back: a tick landing
    // after the retry backoff would push the visibility timeout out to the
    // heartbeat extension and delay the retry far past its schedule.
    stopHeartbeat();
    const failure = classifyRestoreFailure(error);
    const job = await deps.prisma.restoreJob.findUnique({ where: { id: jobId } });
    const attempt = job?.attempt ?? 1;

    // A target that could not be provisioned (or an artifact read that failed
    // on the network) is retried with backoff; nothing about the data is wrong.
    if (failure.retryable && attempt < deps.env.RESTORE_MAX_ATTEMPTS) {
      if (target && provisioner) await provisioner.drop(target).catch(() => undefined);
      const backoffMs = Math.min(
        deps.env.BACKUP_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1),
        15 * 60 * 1000,
      );
      await deps.prisma.restoreJob.update({
        where: { id: jobId },
        data: {
          status: 'APPROVED',
          failureCategory: failure.category,
          failureDetail: failure.detail,
          heartbeatAt: new Date(),
        },
      });
      if (deps.restoreQueue.changeVisibility) {
        await deps.restoreQueue.changeVisibility(message.receiptHandle, backoffMs);
      } else {
        await deps.restoreQueue.delete(message.receiptHandle);
      }
      deps.log('restore_retry_scheduled', {
        jobId,
        category: failure.category,
        attempt,
        backoffMs,
      });
      return 'retry-scheduled';
    }

    // A verification mismatch keeps the target: the operator has to look at
    // what came back. Every other failure drops it, so a half-restored database
    // is never left lying around.
    const preserveTarget = failure.category === 'RESTORE_VERIFICATION_MISMATCH';
    if (target && provisioner && !preserveTarget) {
      await provisioner
        .drop(target)
        .catch((dropError: unknown) =>
          deps.log('restore_target_drop_failed', { jobId, error: String(dropError) }),
        );
    }

    await deps.prisma.$transaction(async (tx) => {
      await tx.restoreJob.update({
        where: { id: jobId },
        data: {
          status: 'FAILED',
          failureCategory: failure.category,
          failureDetail: failure.detail,
          targetDatabase: preserveTarget ? target?.databaseName : null,
          heartbeatAt: new Date(),
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'SYSTEM',
        action: 'RESTORE_FAILED',
        resourceType: 'restore_job',
        resourceId: jobId,
        organisationId: job?.organisationId,
        metadata: {
          category: failure.category,
          detail: failure.detail,
          targetPreserved: preserveTarget,
          targetDatabase: preserveTarget ? target?.databaseName : null,
        } as Prisma.InputJsonValue,
      });
    });
    await deps.restoreQueue.delete(message.receiptHandle);
    deps.log('restore_failed', { jobId, category: failure.category });
    return 'failed';
  } finally {
    stopHeartbeat();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** True only when a restore completed and passed every post-restore check. */
export function isRestoreReady(job: { status: string }): boolean {
  return job.status === 'READY' || job.status === 'COMPLETED';
}
