import { createHash } from 'node:crypto';
import { setInterval as setIntervalTimer, clearInterval as clearIntervalTimer } from 'node:timers';
import type { Prisma, PrismaClient } from '@restorepoint/database';
import { writeAuditEvent } from '@restorepoint/database';
import type { Env } from '@restorepoint/config';
import type { ArtifactRef, ArtifactStore, JobQueue, QueueMessage } from '@restorepoint/aws';
import { listArchive } from './pgrestore.js';
import {
  ArtifactMissing,
  ChecksumMismatch,
  MetadataInconsistent,
  classifyVerificationFailure,
  type VerificationFailureCategory,
} from './failures.js';
import type { VerificationRequestedMessage } from '../aws.js';

export interface VerificationWorkerDeps {
  prisma: PrismaClient;
  artifactStore: ArtifactStore;
  verificationQueue: JobQueue<VerificationRequestedMessage>;
  env: Env;
  log: (event: string, fields: Record<string, unknown>) => void;
}

export type VerificationOutcome =
  'not-claimed' | 'verified' | 'quarantined' | 'failed' | 'retry-scheduled';

const CHECKSUM_METHOD = 'CHECKSUM_RECOMPUTE';
const ARCHIVE_METHOD = 'ARCHIVE_LISTING';
const METADATA_METHOD = 'METADATA_CONSISTENCY';

/** Categories whose artifact is untrustworthy and gets moved out of the way. */
const QUARANTINE_CATEGORIES: VerificationFailureCategory[] = [
  'CHECKSUM_MISMATCH',
  'ARCHIVE_INVALID',
  'METADATA_INCONSISTENT',
];

/**
 * Whether a backup may be used to restore. Only VERIFIED counts: an artifact
 * that exists in storage but has not passed verification is an unverified
 * blob, not a backup (docs/backup-lifecycle.md). Phase 7's restore engine
 * calls this, and the API reports it, so the rule lives in one place.
 */
export function isRestorable(job: { status: string }): boolean {
  return job.status === 'VERIFIED';
}

interface CheckReport {
  method: string;
  passed: boolean;
  report: Prisma.InputJsonValue;
}

async function recordRun(
  deps: VerificationWorkerDeps,
  backupJobId: string,
  method: string,
): Promise<string> {
  const run = await deps.prisma.verificationRun.create({
    data: { backupJobId, method, status: 'RUNNING' },
  });
  return run.id;
}

async function finishRun(
  deps: VerificationWorkerDeps,
  runId: string,
  passed: boolean,
  report: Prisma.InputJsonValue,
  recomputedSha256?: string,
): Promise<void> {
  await deps.prisma.verificationRun.update({
    where: { id: runId },
    data: {
      status: passed ? 'PASSED' : 'FAILED',
      finishedAt: new Date(),
      report,
      ...(recomputedSha256 ? { recomputedSha256 } : {}),
    },
  });
}

/** 1. Metadata consistency: recorded size and version against the object. */
async function checkMetadata(
  deps: VerificationWorkerDeps,
  artifact: {
    id: string;
    s3Bucket: string;
    s3Key: string;
    s3VersionId: string;
    sizeBytes: bigint;
    engineVersion: string;
    format: string;
    sha256: string;
    backupJobId: string;
  },
  organisationId: string,
): Promise<CheckReport> {
  const runId = await recordRun(deps, artifact.backupJobId, METADATA_METHOD);
  const recordedSize = Number(artifact.sizeBytes);
  const expectedPrefix = `org/${organisationId}/`;
  const problems: string[] = [];

  if (!artifact.s3Key.startsWith(expectedPrefix)) {
    problems.push(`key ${artifact.s3Key} is outside the organisation prefix ${expectedPrefix}`);
  }
  if (!/^\d+\.\d+/.test(artifact.engineVersion)) {
    problems.push(`engine version '${artifact.engineVersion}' is not a version string`);
  }
  if (artifact.format !== 'PGDUMP_CUSTOM') {
    problems.push(`unexpected artifact format '${artifact.format}'`);
  }
  if (!/^[0-9a-f]{64}$/.test(artifact.sha256)) {
    problems.push('recorded sha256 is not a hex digest');
  }

  const head = await deps.artifactStore.headObject({
    bucket: artifact.s3Bucket,
    key: artifact.s3Key,
    versionId: artifact.s3VersionId,
  });
  if (!head) {
    await finishRun(deps, runId, false, { problems: ['object not found in storage'] });
    throw new ArtifactMissing(`artifact ${artifact.s3Key} is not in storage`);
  }
  if (head.sizeBytes !== recordedSize) {
    problems.push(`recorded size ${recordedSize} != object size ${head.sizeBytes}`);
  }

  const passed = problems.length === 0;
  await finishRun(deps, runId, passed, {
    recordedSize,
    objectSize: head.sizeBytes,
    engineVersion: artifact.engineVersion,
    problems,
  });
  if (!passed) throw new MetadataInconsistent(problems.join('; '));
  return { method: METADATA_METHOD, passed, report: { recordedSize, objectSize: head.sizeBytes } };
}

/** 2. Checksum: read the bytes back and recompute SHA-256. */
async function checkChecksum(
  deps: VerificationWorkerDeps,
  artifact: { backupJobId: string; sha256: string; sizeBytes: bigint },
  ref: ArtifactRef,
): Promise<CheckReport> {
  const runId = await recordRun(deps, artifact.backupJobId, CHECKSUM_METHOD);
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = await deps.artifactStore.openReadStream(ref);
  for await (const chunk of stream) {
    const buf = Buffer.from(chunk);
    hash.update(buf);
    bytes += buf.length;
  }
  const recomputed = hash.digest('hex');
  const recorded = artifact.sha256;
  const sizeMatches = bytes === Number(artifact.sizeBytes);
  const passed = recomputed === recorded && sizeMatches;

  await finishRun(
    deps,
    runId,
    passed,
    { recorded, recomputed, bytesRead: bytes, sizeMatches },
    recomputed,
  );
  if (!passed) {
    throw new ChecksumMismatch(
      `recorded ${recorded} recomputed ${recomputed} bytesRead ${bytes} recordedSize ${Number(
        artifact.sizeBytes,
      )}`,
    );
  }
  return { method: CHECKSUM_METHOD, passed, report: { recomputed, bytesRead: bytes } };
}

/** 3. Archive structure: pg_restore --list must parse a real table of contents. */
async function checkArchive(
  deps: VerificationWorkerDeps,
  artifact: { backupJobId: string; sizeBytes: bigint },
  ref: ArtifactRef,
): Promise<CheckReport> {
  const runId = await recordRun(deps, artifact.backupJobId, ARCHIVE_METHOD);
  const stream = await deps.artifactStore.openReadStream(ref);
  const listing = await listArchive(deps.env.PG_RESTORE_BIN, stream);
  // A custom-format archive of a genuinely empty database still lists header
  // comments but no entries. Treat that as valid only for an implausibly
  // small artifact; anything larger with no entries is a broken archive.
  const EMPTY_DB_MAX_BYTES = 64 * 1024;
  const emptyButPlausible =
    listing.entries.length === 0 && Number(artifact.sizeBytes) <= EMPTY_DB_MAX_BYTES;
  const passed = listing.entries.length > 0 || emptyButPlausible;

  await finishRun(deps, runId, passed, {
    entryCount: listing.entries.length,
    lineCount: listing.lineCount,
    emptyDatabase: emptyButPlausible,
    sample: listing.entries.slice(0, 10),
  });
  if (!passed) {
    throw new Error(
      `archive listing produced no entries for a ${Number(artifact.sizeBytes)} byte artifact`,
    );
  }
  return { method: ARCHIVE_METHOD, passed, report: { entryCount: listing.entries.length } };
}

function startHeartbeat(deps: VerificationWorkerDeps, jobId: string): () => void {
  const timer = setIntervalTimer(() => {
    deps.prisma.backupJob
      .update({ where: { id: jobId }, data: { heartbeatAt: new Date() } })
      .catch((error: unknown) =>
        deps.log('verification_heartbeat_failed', { jobId, error: String(error) }),
      );
  }, deps.env.BACKUP_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  return () => clearIntervalTimer(timer);
}

/**
 * Runs one verification job: claim the job by lease, then three independent
 * checks, each with its own VerificationRun row. Passing all three moves the
 * job to VERIFIED (the only state that counts toward RPO); a failed check
 * either quarantines the artifact or, for a retryable read error, backs off.
 */
export async function runVerification(
  deps: VerificationWorkerDeps,
  message: QueueMessage<VerificationRequestedMessage>,
): Promise<VerificationOutcome> {
  const jobId = message.payload.backupJobId;
  const leaseBefore = new Date(Date.now() - deps.env.BACKUP_STALE_AFTER_MS);

  // Lease-based claim: the job is claimable only while VERIFYING and without a
  // fresh heartbeat, so two workers cannot verify the same artifact at once
  // and a crashed verifier's job is picked up again once its lease lapses.
  const claimed = await deps.prisma.backupJob.updateMany({
    where: {
      id: jobId,
      status: 'VERIFYING',
      OR: [{ heartbeatAt: null }, { heartbeatAt: { lt: leaseBefore } }],
    },
    data: { heartbeatAt: new Date(), verificationAttempts: { increment: 1 } },
  });
  if (claimed.count === 0) {
    await deps.verificationQueue.delete(message.receiptHandle);
    return 'not-claimed';
  }

  const stopHeartbeat = startHeartbeat(deps, jobId);
  try {
    const job = await deps.prisma.backupJob.findUniqueOrThrow({
      where: { id: jobId },
      include: { artifact: true },
    });
    const artifact = job.artifact;
    if (!artifact) {
      throw new MetadataInconsistent(`job ${jobId} is VERIFYING but has no artifact row`);
    }
    const ref: ArtifactRef = {
      bucket: artifact.s3Bucket,
      key: artifact.s3Key,
      versionId: artifact.s3VersionId,
    };

    const reports: CheckReport[] = [];
    reports.push(await checkMetadata(deps, artifact, job.organisationId));
    reports.push(await checkChecksum(deps, artifact, ref));
    reports.push(await checkArchive(deps, artifact, ref));

    await deps.prisma.$transaction(async (tx) => {
      await tx.backupJob.update({
        where: { id: jobId },
        data: {
          status: 'VERIFIED',
          completedAt: new Date(),
          heartbeatAt: new Date(),
          failureCategory: null,
          failureDetail: null,
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'SYSTEM',
        action: 'BACKUP_VERIFIED',
        resourceType: 'backup_job',
        resourceId: jobId,
        organisationId: job.organisationId,
        metadata: {
          sha256: artifact.sha256,
          sizeBytes: Number(artifact.sizeBytes),
          checks: reports.map((r) => r.method),
        } as Prisma.InputJsonValue,
      });
    });

    await deps.verificationQueue.delete(message.receiptHandle);
    deps.log('backup_verified', { jobId, sha256: artifact.sha256 });
    return 'verified';
  } catch (error) {
    const failure = classifyVerificationFailure(error);
    const job = await deps.prisma.backupJob.findUnique({ where: { id: jobId } });
    const attempts = job?.verificationAttempts ?? 1;

    if (!failure.retryable) {
      if (QUARANTINE_CATEGORIES.includes(failure.category)) {
        await quarantine(deps, jobId, failure.category, failure.detail);
        await deps.verificationQueue.delete(message.receiptHandle);
        deps.log('backup_quarantined', { jobId, category: failure.category });
        return 'quarantined';
      }
      await failJob(deps, jobId, failure.category, failure.detail, job?.organisationId);
      await deps.verificationQueue.delete(message.receiptHandle);
      deps.log('verification_failed', { jobId, category: failure.category });
      return 'failed';
    }

    if (attempts >= deps.env.VERIFICATION_MAX_ATTEMPTS) {
      await failJob(
        deps,
        jobId,
        failure.category,
        `${failure.detail} (after ${attempts} verification attempts)`,
        job?.organisationId,
      );
      await deps.verificationQueue.delete(message.receiptHandle);
      deps.log('verification_failed_exhausted', { jobId, category: failure.category, attempts });
      return 'failed';
    }

    // Leave the job VERIFYING and let the message come back after a backoff;
    // the stale-heartbeat lease above is what lets it be re-claimed.
    const backoffMs = Math.min(
      deps.env.BACKUP_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
      15 * 60 * 1000,
    );
    await deps.prisma.backupJob.update({
      where: { id: jobId },
      data: {
        failureCategory: failure.category,
        failureDetail: failure.detail,
        heartbeatAt: new Date(Date.now() - deps.env.BACKUP_STALE_AFTER_MS - 1),
      },
    });
    if (deps.verificationQueue.changeVisibility) {
      await deps.verificationQueue.changeVisibility(message.receiptHandle, backoffMs);
    }
    deps.log('verification_retry_scheduled', {
      jobId,
      category: failure.category,
      attempts,
      backoffMs,
    });
    return 'retry-scheduled';
  } finally {
    stopHeartbeat();
  }
}

async function quarantine(
  deps: VerificationWorkerDeps,
  jobId: string,
  category: VerificationFailureCategory,
  detail: string,
): Promise<void> {
  const job = await deps.prisma.backupJob.findUniqueOrThrow({
    where: { id: jobId },
    include: { artifact: true },
  });
  const artifact = job.artifact;
  let movedKey: string | null = null;
  let movedVersion = '';
  if (artifact) {
    try {
      const moved = await deps.artifactStore.quarantine(
        { bucket: artifact.s3Bucket, key: artifact.s3Key, versionId: artifact.s3VersionId },
        category.toLowerCase(),
      );
      movedKey = moved.key;
      movedVersion = moved.versionId;
    } catch (error) {
      // If the object cannot be moved (already gone, permissions), the job
      // still must not be treated as restorable. Record why and carry on.
      deps.log('quarantine_move_failed', { jobId, error: String(error) });
    }
  }

  await deps.prisma.$transaction(async (tx) => {
    if (artifact && movedKey) {
      // The artifact row follows the object: a quarantined blob must not keep
      // pointing at a key that no longer holds it.
      await tx.backupArtifact.update({
        where: { id: artifact.id },
        data: { s3Key: movedKey, s3VersionId: movedVersion || 'unversioned' },
      });
    }
    await tx.backupJob.update({
      where: { id: jobId },
      data: {
        status: 'QUARANTINED',
        failureCategory: category,
        failureDetail: detail,
        completedAt: new Date(),
        heartbeatAt: new Date(),
      },
    });
    await writeAuditEvent(tx, {
      actorType: 'SYSTEM',
      action: 'BACKUP_QUARANTINED',
      resourceType: 'backup_job',
      resourceId: jobId,
      organisationId: job.organisationId,
      metadata: { category, movedKey, detail } as Prisma.InputJsonValue,
    });
  });
}

async function failJob(
  deps: VerificationWorkerDeps,
  jobId: string,
  category: VerificationFailureCategory,
  detail: string,
  organisationId?: string,
): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    await tx.backupJob.update({
      where: { id: jobId },
      data: {
        status: 'FAILED',
        failureCategory: category,
        failureDetail: detail,
        completedAt: new Date(),
        heartbeatAt: new Date(),
      },
    });
    await writeAuditEvent(tx, {
      actorType: 'SYSTEM',
      action: 'BACKUP_VERIFICATION_FAILED',
      resourceType: 'backup_job',
      resourceId: jobId,
      organisationId,
      metadata: { category, detail } as Prisma.InputJsonValue,
    });
  });
}
