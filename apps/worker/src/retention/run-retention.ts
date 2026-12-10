import type { ArtifactStore } from '@restorepoint/aws';
import { Prisma, writeAuditEvent } from '@restorepoint/database';
import type { PrismaClient } from '@restorepoint/database';
import { retentionHorizonMs, selectArtifactsToExpire } from './selection.js';

/**
 * Retention execution: retire artifacts the policy no longer keeps.
 *
 * What "retire" means here, precisely:
 *
 * - The stored object is deleted, so the bytes stop costing money and stop
 *   being restorable.
 * - The row is NOT deleted. It gets `expired_at` and a reason, and an
 *   `ARTIFACT_EXPIRED` audit event is written naming the checksum, the size and
 *   the policy. History outlives the bytes: an auditor can still see that a
 *   backup existed, was verified, and when it was retired, and by what rule.
 * - An artifact a restore job still needs is skipped, not deleted. Deleting the
 *   source of a queued restore would turn a working restore into a failure
 *   nobody asked for.
 */
const ACTIVE_RESTORE_STATUSES = [
  'REQUESTED',
  'APPROVED',
  'PROVISIONING',
  'VERIFYING_SOURCE',
  'RESTORING',
  'VERIFYING_RESTORE',
] as const;

export interface RetentionDeps {
  prisma: PrismaClient;
  artifactStore: ArtifactStore;
  log: (event: string, fields: Record<string, unknown>) => void;
  now?: () => Date;
}

export interface RetentionTickResult {
  instancesExamined: number;
  expired: number;
  bytesFreed: bigint;
  skippedActiveRestore: number;
  failed: number;
  skippedNoPolicy: number;
}

export async function runRetentionTick(deps: RetentionDeps): Promise<RetentionTickResult> {
  const result: RetentionTickResult = {
    instancesExamined: 0,
    expired: 0,
    bytesFreed: 0n,
    skippedActiveRestore: 0,
    failed: 0,
    skippedNoPolicy: 0,
  };
  const now = deps.now ? deps.now() : new Date();

  // The worker role reads across organisations by design; retention is a
  // platform job, not a request. Scanning live artifacts is bounded by the
  // bucket windows, so this is one query per tick rather than per instance.
  const live = await deps.prisma.backupArtifact.findMany({
    where: { expiredAt: null },
    select: {
      id: true,
      uploadedAt: true,
      sizeBytes: true,
      sha256: true,
      s3Bucket: true,
      s3Key: true,
      s3VersionId: true,
      backupJob: { select: { id: true, databaseInstanceId: true, organisationId: true } },
    },
    orderBy: { uploadedAt: 'desc' },
  });

  const byInstance = new Map<string, typeof live>();
  for (const artifact of live) {
    const instanceId = artifact.backupJob.databaseInstanceId;
    const bucket = byInstance.get(instanceId);
    if (bucket) bucket.push(artifact);
    else byInstance.set(instanceId, [artifact]);
  }

  for (const [instanceId, artifacts] of byInstance) {
    result.instancesExamined += 1;

    // The policy comes from the instance's schedule. Without a schedule there
    // is no stated intent to prune, so nothing is pruned: retention is not a
    // licence to delete backups nobody asked about.
    const schedule = await deps.prisma.backupSchedule.findFirst({
      where: { databaseInstanceId: instanceId },
      orderBy: { createdAt: 'desc' },
      select: {
        retentionPolicy: {
          select: { id: true, keepDaily: true, keepWeekly: true, keepMonthly: true },
        },
      },
    });
    if (!schedule) {
      result.skippedNoPolicy += 1;
      continue;
    }
    const policy = schedule.retentionPolicy;

    const decision = selectArtifactsToExpire(artifacts, policy, now);
    if (decision.expire.length === 0) continue;

    const busy = await deps.prisma.restoreJob.findMany({
      where: {
        backupArtifactId: { in: decision.expire.map((artifact) => artifact.id) },
        status: { in: [...ACTIVE_RESTORE_STATUSES] },
      },
      select: { backupArtifactId: true },
    });
    const busyIds = new Set(busy.map((job) => job.backupArtifactId));

    for (const artifact of decision.expire) {
      if (busyIds.has(artifact.id)) {
        result.skippedActiveRestore += 1;
        deps.log('artifact_retained_for_restore', {
          artifactId: artifact.id,
          instanceId,
        });
        continue;
      }

      const reason = `retention:${policy.id}:keep-daily=${policy.keepDaily},keep-weekly=${policy.keepWeekly},keep-monthly=${policy.keepMonthly}`;
      try {
        await deps.artifactStore.delete({
          bucket: artifact.s3Bucket,
          key: artifact.s3Key,
          versionId: artifact.s3VersionId,
        });
      } catch (error) {
        // The row stays live so the next tick tries again: an object that could
        // not be deleted is not an artifact that has been retired.
        result.failed += 1;
        deps.log('artifact_delete_failed', {
          artifactId: artifact.id,
          instanceId,
          error: String(error),
        });
        continue;
      }

      await deps.prisma.$transaction(async (tx) => {
        await tx.backupArtifact.update({
          where: { id: artifact.id },
          data: { expiredAt: now, expiredReason: reason },
        });
        await writeAuditEvent(tx, {
          organisationId: artifact.backupJob.organisationId,
          actorType: 'SYSTEM',
          action: 'ARTIFACT_EXPIRED',
          resourceType: 'backup_artifact',
          resourceId: artifact.id,
          metadata: {
            backupJobId: artifact.backupJob.id,
            instanceId,
            policyId: policy.id,
            keepDaily: policy.keepDaily,
            keepWeekly: policy.keepWeekly,
            keepMonthly: policy.keepMonthly,
            sizeBytes: artifact.sizeBytes.toString(),
            sha256: artifact.sha256,
            s3Bucket: artifact.s3Bucket,
            s3Key: artifact.s3Key,
          } as Prisma.InputJsonValue,
        });
      });

      result.expired += 1;
      result.bytesFreed += artifact.sizeBytes;
      deps.log('artifact_expired', {
        artifactId: artifact.id,
        instanceId,
        sizeBytes: artifact.sizeBytes.toString(),
        reason,
      });
    }
  }

  return result;
}

/** Re-exported so the API can reuse the horizon without depending on the worker. */
export { retentionHorizonMs };
