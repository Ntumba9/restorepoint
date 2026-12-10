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
 * Publishes unpublished outbox rows to their queue, oldest first. Publishing
 * and stamping published_at are not atomic with SQS, so a crash between them
 * can re-send a row; the idempotency key on the job absorbs that. Rows are
 * claimed with a conditional update so two dispatchers cannot double-send.
 */
export async function publishPendingOutboxEvents(deps: DispatcherDeps): Promise<number> {
  const pending = await deps.prisma.outboxEvent.findMany({
    where: { publishedAt: null },
    orderBy: { createdAt: 'asc' },
    take: 50,
  });
  let published = 0;
  for (const event of pending) {
    const claimed = await deps.prisma.outboxEvent.updateMany({
      where: { id: event.id, publishedAt: null },
      data: { publishedAt: new Date() },
    });
    if (claimed.count === 0) continue; // another dispatcher beat us to it
    try {
      if (event.eventType === 'BACKUP_REQUESTED') {
        await deps.backupQueue.send(
          event.payload as unknown as BackupRequestedMessage,
          `backup:${event.id}`,
        );
      } else if (event.eventType === 'VERIFICATION_REQUESTED') {
        await deps.verificationQueue.send(
          event.payload as unknown as VerificationRequestedMessage,
          `verification:${event.id}`,
        );
      } else if (event.eventType === 'RESTORE_REQUESTED') {
        await deps.restoreQueue.send(
          event.payload as unknown as RestoreRequestedMessage,
          `restore:${event.id}`,
        );
      } else {
        deps.log('outbox_unknown_event_type', { eventId: event.id, eventType: event.eventType });
      }
      published += 1;
    } catch (error) {
      // Un-stamp so the row is retried on the next poll.
      await deps.prisma.outboxEvent.updateMany({
        where: { id: event.id },
        data: { publishedAt: null },
      });
      throw error;
    }
  }
  return published;
}
