import type { PrismaClient } from '@restorepoint/database';
import { writeAuditEvent } from '@restorepoint/database';

const IN_FLIGHT_STATUSES = [
  'PROVISIONING',
  'VERIFYING_SOURCE',
  'RESTORING',
  'VERIFYING_RESTORE',
] as const;

/**
 * Finds restores whose worker stopped heartbeating mid-flight and puts them
 * back to APPROVED with a fresh queue message. Re-provisioning drops the
 * target database first, so a re-driven restore rebuilds from scratch instead
 * of continuing on top of a half-restored database.
 */
export async function recoverStaleRestores(
  prisma: PrismaClient,
  staleAfterMs: number,
  log: (event: string, fields: Record<string, unknown>) => void,
): Promise<number> {
  const cutoff = new Date(Date.now() - staleAfterMs);
  const stale = await prisma.restoreJob.findMany({
    where: {
      status: { in: [...IN_FLIGHT_STATUSES] },
      OR: [{ heartbeatAt: null }, { heartbeatAt: { lt: cutoff } }],
    },
    take: 20,
  });

  let requeued = 0;
  for (const job of stale) {
    const moved = await prisma.$transaction(async (tx) => {
      const updated = await tx.restoreJob.updateMany({
        where: { id: job.id, status: job.status },
        data: { status: 'APPROVED', heartbeatAt: new Date() },
      });
      if (updated.count === 0) return false;
      await tx.outboxEvent.create({
        data: {
          organisationId: job.organisationId,
          eventType: 'RESTORE_REQUESTED',
          payload: { restoreJobId: job.id },
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'SYSTEM',
        action: 'RESTORE_REQUEUED_AFTER_CRASH',
        resourceType: 'restore_job',
        resourceId: job.id,
        organisationId: job.organisationId,
        metadata: { previousStatus: job.status, attempt: job.attempt },
      });
      return true;
    });
    if (moved) {
      requeued += 1;
      log('restore_requeued_after_crash', { jobId: job.id, previousStatus: job.status });
    }
  }
  return requeued;
}
