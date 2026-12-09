import type { PrismaClient, Prisma } from '@restorepoint/database';
import { writeAuditEvent } from '@restorepoint/database';

/**
 * Re-drives jobs whose worker disappeared: RUNNING or UPLOADING with no
 * heartbeat within the stale window. The queue message redelivers on its
 * visibility timeout, the job is claimable again, and the next run starts
 * from a clean dump. The dead worker's multipart upload aborts with the
 * process; S3 lifecycle rules on the bucket clean up any residue.
 */
export async function recoverStaleJobs(
  prisma: PrismaClient,
  staleAfterMs: number,
  log: (event: string, fields: Record<string, unknown>) => void,
): Promise<number> {
  const staleBefore = new Date(Date.now() - staleAfterMs);
  const stale = await prisma.backupJob.findMany({
    where: {
      status: { in: ['RUNNING', 'UPLOADING'] },
      heartbeatAt: { lt: staleBefore },
    },
    select: { id: true, organisationId: true, attempt: true, maxAttempts: true },
  });
  let recovered = 0;
  for (const job of stale) {
    const exhausted = job.attempt >= job.maxAttempts;
    await prisma.$transaction(async (tx) => {
      const updated = await tx.backupJob.updateMany({
        where: { id: job.id, status: { in: ['RUNNING', 'UPLOADING'] } },
        data: exhausted
          ? {
              status: 'FAILED',
              failureCategory: 'WORKER_LOST',
              failureDetail: `no heartbeat for ${staleAfterMs}ms on final attempt`,
              completedAt: new Date(),
            }
          : {
              status: 'QUEUED',
              failureCategory: 'WORKER_LOST',
              failureDetail: `no heartbeat for ${staleAfterMs}ms; re-driving`,
            },
      });
      if (updated.count === 0) return; // a live worker just heartbeated
      await writeAuditEvent(tx, {
        actorType: 'SYSTEM',
        action: 'BACKUP_WORKER_LOST',
        resourceType: 'backup_job',
        resourceId: job.id,
        organisationId: job.organisationId,
        metadata: { attempt: job.attempt, exhausted } as Prisma.InputJsonValue,
      });
      recovered += 1;
    });
  }
  if (recovered > 0) log('stale_jobs_recovered', { count: recovered });
  return recovered;
}
