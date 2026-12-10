import type { PrismaClient } from '@restorepoint/database';
import type { JobQueue } from '@restorepoint/aws';
import type {
  BackupRequestedMessage,
  RestoreRequestedMessage,
  VerificationRequestedMessage,
} from '../aws.js';

export interface DispatcherDeps {
  prisma: PrismaClient;
  backupQueue: JobQueue<BackupRequestedMessage>;
  verificationQueue: JobQueue<VerificationRequestedMessage>;
  restoreQueue: JobQueue<RestoreRequestedMessage>;
  log: (event: string, fields: Record<string, unknown>) => void;
}

/**
 * Publishes unpublished outbox rows to their queue, oldest first.
 *
 * Order matters: publish, then stamp. If the process dies between the two the
 * row is still unpublished and the next poll sends it again, which produces a
 * duplicate message the consumer absorbs through the job's idempotency key
 * (the queue is standard, so SQS does not dedupe for us; the job state does).
 * Stamping first would invert that: a crash after the stamp marks the row
 * published with nothing on the queue, and no sweeper looks for it, so the
 * backup, verification or restore silently never runs. A duplicate costs one
 * extra claim attempt; a loss costs the job.
 *
 * Two dispatchers can therefore publish the same row at once. Both then try to
 * stamp it and only the first update succeeds, so the row is counted once.
 */
export async function publishPendingOutboxEvents(deps: DispatcherDeps): Promise<number> {
  const pending = await deps.prisma.outboxEvent.findMany({
    where: { publishedAt: null },
    orderBy: { createdAt: 'asc' },
    take: 50,
  });
  let published = 0;
  for (const event of pending) {
    try {
      await publishEvent(deps, event.id, event.eventType, event.payload);
    } catch (error) {
      // The row stays unpublished, so the next poll retries it. The error is
      // rethrown so a persistent failure is visible rather than a silent spin.
      deps.log('outbox_publish_failed', {
        eventId: event.id,
        eventType: event.eventType,
        error: String(error),
      });
      throw error;
    }
    const stamped = await deps.prisma.outboxEvent.updateMany({
      where: { id: event.id, publishedAt: null },
      data: { publishedAt: new Date() },
    });
    if (stamped.count > 0) published += 1;
  }
  return published;
}

async function publishEvent(
  deps: DispatcherDeps,
  eventId: string,
  eventType: string,
  payload: unknown,
): Promise<void> {
  if (eventType === 'BACKUP_REQUESTED') {
    await deps.backupQueue.send(payload as unknown as BackupRequestedMessage, `backup:${eventId}`);
    return;
  }
  if (eventType === 'VERIFICATION_REQUESTED') {
    await deps.verificationQueue.send(
      payload as unknown as VerificationRequestedMessage,
      `verification:${eventId}`,
    );
    return;
  }
  if (eventType === 'RESTORE_REQUESTED') {
    await deps.restoreQueue.send(
      payload as unknown as RestoreRequestedMessage,
      `restore:${eventId}`,
    );
    return;
  }
  deps.log('outbox_unknown_event_type', { eventId, eventType });
}
