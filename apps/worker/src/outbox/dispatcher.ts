import type { PrismaClient } from '@restorepoint/database';
import type { JobQueue } from '@restorepoint/aws';
import type { FaultInjector } from '../faults.js';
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
  /** Optional failure injection, absent in production. */
  faults?: FaultInjector;
}

/** How long a dispatcher holds a row before another may take it. */
const DEFAULT_LEASE_MS = 60_000;

/**
 * Publishes unpublished outbox rows to their queue, oldest first.
 *
 * Two rules keep this honest:
 *
 * 1. Publish, then stamp. If the process dies between the two the row is still
 *    unpublished and the next poll sends it again, which produces a duplicate
 *    message the consumer absorbs through the job's idempotency key (the queue
 *    is standard, so SQS does not dedupe for us; the job state does). Stamping
 *    first would invert that: a crash after the stamp marks the row published
 *    with nothing on the queue, and no sweeper looks for it, so the backup,
 *    verification or restore silently never runs. A duplicate costs one extra
 *    claim attempt; a loss costs the job.
 *
 * 2. A row is leased while it is being published. The lease is a timestamp, not
 *    a lock: another dispatcher skips the row until the lease lapses, so two of
 *    them do not publish the same row in the same minute, and a dispatcher that
 *    died mid-publish leaves a row that comes back on its own instead of one
 *    that needs a manual fix. A send failure clears the lease so the next poll
 *    retries immediately.
 */
export async function publishPendingOutboxEvents(
  deps: DispatcherDeps,
  options: { leaseMs?: number } = {},
): Promise<number> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const staleBefore = new Date(Date.now() - leaseMs);
  const where = {
    publishedAt: null,
    OR: [{ claimedAt: null }, { claimedAt: { lt: staleBefore } }],
  };

  const pending = await deps.prisma.outboxEvent.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    take: 50,
  });

  let published = 0;
  for (const event of pending) {
    const claim = await deps.prisma.outboxEvent.updateMany({
      where: { id: event.id, ...where },
      data: { claimedAt: new Date(), attempts: { increment: 1 } },
    });
    if (claim.count === 0) continue; // another dispatcher holds the lease

    try {
      await deps.faults?.trip('outbox.publish', { outboxEventId: event.id, type: event.eventType });
      await publishEvent(
        deps,
        event.id,
        event.eventType,
        event.payload,
        event.traceparent ?? undefined,
      );
    } catch (error) {
      // Release the lease so the next poll retries immediately, and rethrow so
      // a persistent failure is visible rather than a silent spin.
      await deps.prisma.outboxEvent
        .updateMany({ where: { id: event.id, publishedAt: null }, data: { claimedAt: null } })
        .catch(() => undefined);
      deps.log('outbox_publish_failed', {
        eventId: event.id,
        eventType: event.eventType,
        error: String(error),
      });
      throw error;
    }

    const stamped = await deps.prisma.outboxEvent.updateMany({
      where: { id: event.id, publishedAt: null },
      data: { publishedAt: new Date(), claimedAt: null },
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
  traceparent: string | undefined,
): Promise<void> {
  if (eventType === 'BACKUP_REQUESTED') {
    await deps.backupQueue.send(
      payload as unknown as BackupRequestedMessage,
      `backup:${eventId}`,
      traceparent,
    );
    return;
  }
  if (eventType === 'VERIFICATION_REQUESTED') {
    await deps.verificationQueue.send(
      payload as unknown as VerificationRequestedMessage,
      `verification:${eventId}`,
      traceparent,
    );
    return;
  }
  if (eventType === 'RESTORE_REQUESTED') {
    await deps.restoreQueue.send(
      payload as unknown as RestoreRequestedMessage,
      `restore:${eventId}`,
      traceparent,
    );
    return;
  }
  deps.log('outbox_unknown_event_type', { eventId, eventType });
}
