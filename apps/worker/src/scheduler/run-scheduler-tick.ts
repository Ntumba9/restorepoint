import { Prisma, writeAuditEvent } from '@restorepoint/database';
import type { PrismaClient } from '@restorepoint/database';
import { CronError, nextOccurrence, parseCron, TimezoneError } from '@restorepoint/scheduling';

/**
 * One pass of the scheduler: execute the schedules the database says are due.
 *
 * The database is authoritative in a narrow, literal sense. The loop holds no
 * timers and keeps no in-memory plan; every tick re-reads `next_run_at` and acts
 * only on rows whose time has come. Restarting the process, or moving the
 * leader to another task, changes nothing about when a schedule fires, because
 * the due time lives in a row, not in a loop.
 *
 * A slot is identified by `schedule:<id>:<scheduled instant>`, which is the
 * backup job's idempotency key. Two leaders overlapping during a handover, or a
 * retry after a crash mid-transaction, therefore cannot queue the same slot
 * twice: the second insert loses to the unique constraint.
 */
const ACTIVE_JOB_STATUSES = ['QUEUED', 'RUNNING', 'UPLOADING', 'VERIFYING'] as const;

export interface SchedulerTickDeps {
  prisma: PrismaClient;
  log: (event: string, fields: Record<string, unknown>) => void;
  /** Injectable clock, so tests do not have to wait for wall time. */
  now?: () => Date;
}

export interface SchedulerTickResult {
  /** Slots that produced a queued backup job. */
  ran: number;
  /** Slots skipped because the instance already had a job in flight. */
  skippedActiveJob: number;
  /** Slots skipped because the instance is disabled. */
  skippedDisabledInstance: number;
  /** Slots skipped because the same slot had already been queued. */
  alreadyQueued: number;
  /** Schedules disabled because their stored expression no longer parses. */
  invalid: number;
}

export async function runSchedulerTick(
  deps: SchedulerTickDeps,
  options: { limit?: number } = {},
): Promise<SchedulerTickResult> {
  const result: SchedulerTickResult = {
    ran: 0,
    skippedActiveJob: 0,
    skippedDisabledInstance: 0,
    alreadyQueued: 0,
    invalid: 0,
  };
  const now = deps.now ? deps.now() : new Date();

  const due = await deps.prisma.backupSchedule.findMany({
    where: { enabled: true, nextRunAt: { not: null, lte: now } },
    orderBy: { nextRunAt: 'asc' },
    take: options.limit ?? 50,
    include: {
      databaseInstance: { select: { id: true, status: true, organisationId: true } },
    },
  });

  for (const schedule of due) {
    const slot = schedule.nextRunAt;
    if (slot === null) continue;

    let next: Date;
    try {
      const spec = parseCron(schedule.cronExpression);
      const fromSlot = nextOccurrence(spec, { after: slot, timezone: schedule.timezone });
      // Normally the next slot is the one after this one. After downtime the
      // slot can still be in the past, and firing every missed slot in a burst
      // is not what "every day at 02:00" means: skip to the first slot after
      // now and say so in the log.
      next =
        fromSlot.getTime() > now.getTime()
          ? fromSlot
          : nextOccurrence(spec, { after: now, timezone: schedule.timezone });
      if (next.getTime() <= now.getTime()) {
        next = nextOccurrence(spec, {
          after: new Date(now.getTime() + 1),
          timezone: schedule.timezone,
        });
      }
    } catch (error) {
      if (!(error instanceof CronError || error instanceof TimezoneError)) throw error;
      // A row edited by hand, or written before the parser got stricter, must
      // not wedge the loop: disable it and say why.
      await deps.prisma.backupSchedule.update({
        where: { id: schedule.id },
        data: { enabled: false, nextRunAt: null },
      });
      deps.log('schedule_invalid_disabled', {
        scheduleId: schedule.id,
        cronExpression: schedule.cronExpression,
        timezone: schedule.timezone,
        error: String(error),
      });
      result.invalid += 1;
      continue;
    }

    if (schedule.databaseInstance.status === 'DISABLED') {
      await deps.prisma.backupSchedule.update({
        where: { id: schedule.id },
        data: { nextRunAt: next },
      });
      deps.log('schedule_skipped_disabled_instance', {
        scheduleId: schedule.id,
        instanceId: schedule.databaseInstanceId,
      });
      result.skippedDisabledInstance += 1;
      continue;
    }

    const idempotencyKey = `schedule:${schedule.id}:${slot.toISOString()}`;
    try {
      const outcome = await deps.prisma.$transaction(async (tx) => {
        const active = await tx.backupJob.findFirst({
          where: {
            databaseInstanceId: schedule.databaseInstanceId,
            status: { in: [...ACTIVE_JOB_STATUSES] },
          },
          select: { id: true },
        });
        if (active) {
          // One active job per instance is the platform's rule, and a scheduled
          // run is no exception. The slot is skipped, not deferred: a backup
          // that starts hours late is not the backup the schedule described.
          await tx.backupSchedule.update({
            where: { id: schedule.id },
            data: { nextRunAt: next },
          });
          return { kind: 'skipped_active' as const, activeJobId: active.id };
        }

        const job = await tx.backupJob.create({
          data: {
            organisationId: schedule.databaseInstance.organisationId,
            databaseInstanceId: schedule.databaseInstanceId,
            scheduleId: schedule.id,
            trigger: 'SCHEDULED',
            idempotencyKey,
          },
        });
        await tx.outboxEvent.create({
          data: {
            organisationId: schedule.databaseInstance.organisationId,
            eventType: 'BACKUP_REQUESTED',
            payload: { backupJobId: job.id },
          },
        });
        await writeAuditEvent(tx, {
          organisationId: schedule.databaseInstance.organisationId,
          actorType: 'SYSTEM',
          action: 'BACKUP_SCHEDULED',
          resourceType: 'backup_job',
          resourceId: job.id,
          metadata: {
            scheduleId: schedule.id,
            slot: slot.toISOString(),
          } as Prisma.InputJsonValue,
        });
        await tx.backupSchedule.update({
          where: { id: schedule.id },
          data: { nextRunAt: next, lastRunAt: now },
        });
        return { kind: 'ran' as const, jobId: job.id };
      });

      if (outcome.kind === 'ran') {
        result.ran += 1;
        deps.log('schedule_ran', {
          scheduleId: schedule.id,
          instanceId: schedule.databaseInstanceId,
          jobId: outcome.jobId,
          slot: slot.toISOString(),
          nextRunAt: next.toISOString(),
        });
      } else {
        result.skippedActiveJob += 1;
        deps.log('schedule_skipped_active_job', {
          scheduleId: schedule.id,
          instanceId: schedule.databaseInstanceId,
          activeJobId: outcome.activeJobId,
        });
      }
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // Another leader queued this slot first (handover overlap), or this is a
        // retry after a crash between the insert and the commit. Either way the
        // slot exists; advance so the loop stops looking at it.
        await deps.prisma.backupSchedule.update({
          where: { id: schedule.id },
          data: { nextRunAt: next },
        });
        result.alreadyQueued += 1;
        deps.log('schedule_slot_already_queued', {
          scheduleId: schedule.id,
          slot: slot.toISOString(),
        });
        continue;
      }
      deps.log('schedule_tick_failed', { scheduleId: schedule.id, error: String(error) });
    }
  }

  return result;
}
