import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, withOrganisationContext, writeAuditEvent } from '@restorepoint/database';
import { isRestorable } from './restorable';
import { SessionUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { currentTraceparent } from '@restorepoint/observability';

const ACTIVE_JOB_STATUSES = ['QUEUED', 'RUNNING', 'UPLOADING', 'VERIFYING'] as const;

@Injectable()
export class BackupJobsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records backup intent: one backup_jobs row plus its outbox_events row in
   * a single transaction. The dispatcher publishes from the outbox, so the
   * request cannot be lost between the database and SQS. Callers pass an
   * Idempotency-Key header; a repeat with the same key returns the existing
   * job instead of creating a second one.
   */
  async requestBackup(user: SessionUser, instanceId: string, idempotencyKey?: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const instance = await tx.databaseInstance.findFirst({
        where: { id: instanceId, organisationId: user.organisationId },
      });
      if (!instance) throw new NotFoundException('database instance not found');
      if (instance.status === 'DISABLED') {
        throw new UnprocessableEntityException('database instance is disabled');
      }

      const key = idempotencyKey ?? `manual:${instanceId}:${randomUUID()}`;
      const existing = await tx.backupJob.findUnique({ where: { idempotencyKey: key } });
      if (existing) {
        if (existing.organisationId !== user.organisationId) {
          // Never leak another organisation's job through a key collision.
          throw new ConflictException('idempotency key already used');
        }
        return { job: this.toResponse(existing), deduplicated: true };
      }

      const active = await tx.backupJob.findFirst({
        where: { databaseInstanceId: instanceId, status: { in: [...ACTIVE_JOB_STATUSES] } },
      });
      if (active) {
        throw new ConflictException(
          `instance already has an active backup job (${active.id}); wait for it to finish or cancel it`,
        );
      }

      const job = await tx.backupJob.create({
        data: {
          organisationId: user.organisationId,
          databaseInstanceId: instanceId,
          trigger: 'MANUAL',
          idempotencyKey: key,
        },
      });
      await tx.outboxEvent.create({
        data: {
          organisationId: user.organisationId,
          eventType: 'BACKUP_REQUESTED',
          payload: { backupJobId: job.id },
          // The trace of the request that asked for this backup. Null when the
          // row is written outside a request, which is the honest answer.
          traceparent: currentTraceparent(),
        },
      });
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'BACKUP_REQUESTED',
        resourceType: 'backup_job',
        resourceId: job.id,
        metadata: { instanceId, trigger: 'MANUAL' } as Prisma.InputJsonValue,
      });
      return { job: this.toResponse(job), deduplicated: false };
    });
  }

  async list(user: SessionUser, instanceId?: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const jobs = await tx.backupJob.findMany({
        where: {
          organisationId: user.organisationId,
          ...(instanceId ? { databaseInstanceId: instanceId } : {}),
        },
        include: { artifact: true, verificationRuns: { orderBy: { startedAt: 'asc' } } },
        orderBy: { queuedAt: 'desc' },
        take: 100,
      });
      return jobs.map((job) => this.toResponse(job));
    });
  }

  async get(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const job = await tx.backupJob.findFirst({
        where: { id, organisationId: user.organisationId },
        include: { artifact: true, verificationRuns: { orderBy: { startedAt: 'asc' } } },
      });
      if (!job) throw new NotFoundException('backup job not found');
      return this.toResponse(job);
    });
  }

  private toResponse(job: {
    id: string;
    databaseInstanceId: string;
    trigger: string;
    status: string;
    attempt: number;
    maxAttempts: number;
    idempotencyKey: string;
    failureCategory: string | null;
    failureDetail: string | null;
    queuedAt: Date;
    startedAt: Date | null;
    completedAt: Date | null;
    artifact?: {
      id: string;
      sizeBytes: bigint;
      sha256: string;
      engineVersion: string;
      uploadedAt: Date;
    } | null;
    verificationRuns?: {
      id: string;
      method: string;
      status: string;
      recomputedSha256: string | null;
      report: Prisma.JsonValue | null;
      startedAt: Date;
      finishedAt: Date | null;
    }[];
  }) {
    return {
      id: job.id,
      databaseInstanceId: job.databaseInstanceId,
      trigger: job.trigger,
      status: job.status,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      idempotencyKey: job.idempotencyKey,
      failureCategory: job.failureCategory,
      failureDetail: job.failureDetail,
      queuedAt: job.queuedAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      artifact: job.artifact
        ? {
            id: job.artifact.id,
            sizeBytes: Number(job.artifact.sizeBytes),
            sha256: job.artifact.sha256,
            engineVersion: job.artifact.engineVersion,
            uploadedAt: job.artifact.uploadedAt,
          }
        : null,
      // Only a VERIFIED backup may be restored; this flag is the same rule the
      // restore engine enforces in Phase 7.
      restorable: isRestorable(job),
      verificationRuns: (job.verificationRuns ?? []).map((run) => ({
        id: run.id,
        method: run.method,
        status: run.status,
        recomputedSha256: run.recomputedSha256,
        report: run.report,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
      })),
    };
  }
}
