import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, withOrganisationContext, writeAuditEvent } from '@restorepoint/database';
import { SessionUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { CompleteRestoreDto, CreateRestoreDto, RejectRestoreDto } from './dto';
import { currentTraceparent } from '@restorepoint/observability';

/** Statuses in which a restore can still be decided (approved or rejected). */
const AWAITING_APPROVAL = 'REQUESTED';

@Injectable()
export class RestoresService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records restore intent for one verified artifact. Nothing runs until a
   * second person approves: a restore is the highest-blast-radius operation
   * the platform offers (docs/restoration-lifecycle.md).
   */
  async request(user: SessionUser, dto: CreateRestoreDto, idempotencyKey?: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const artifact = await tx.backupArtifact.findFirst({
        where: { id: dto.backupArtifactId },
        include: { backupJob: true },
      });
      if (!artifact || artifact.backupJob.organisationId !== user.organisationId) {
        throw new NotFoundException('backup artifact not found');
      }
      if (artifact.backupJob.status !== 'VERIFIED') {
        throw new UnprocessableEntityException(
          `artifact belongs to a backup that is ${artifact.backupJob.status}, not VERIFIED; only verified backups can be restored`,
        );
      }
      if (artifact.expiresAt && artifact.expiresAt.getTime() < Date.now()) {
        throw new UnprocessableEntityException('artifact has expired under its retention policy');
      }

      const key = idempotencyKey ?? `restore:${artifact.id}:${randomUUID()}`;
      const existing = await tx.restoreJob.findUnique({ where: { idempotencyKey: key } });
      if (existing) {
        if (existing.organisationId !== user.organisationId) {
          throw new ConflictException('idempotency key already used');
        }
        return { restore: await this.toResponse(tx, existing.id), deduplicated: true };
      }

      const job = await tx.restoreJob.create({
        data: {
          organisationId: user.organisationId,
          backupArtifactId: artifact.id,
          targetDescription: dto.targetDescription,
          requestedById: user.userId,
          idempotencyKey: key,
          ...(dto.rtoTargetMinutes ? { rtoTargetMinutes: dto.rtoTargetMinutes } : {}),
        },
      });
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'RESTORE_REQUESTED',
        resourceType: 'restore_job',
        resourceId: job.id,
        metadata: {
          backupArtifactId: artifact.id,
          backupJobId: artifact.backupJobId,
          targetDescription: dto.targetDescription,
        } as Prisma.InputJsonValue,
      });
      return { restore: await this.toResponse(tx, job.id), deduplicated: false };
    });
  }

  /**
   * Approves a restore. Four-eyes is enforced in code: the approver must be a
   * different person from the requester. An OWNER may approve their own
   * request as break-glass, which is recorded as selfApproved on the row and in
   * the audit event so it shows up in review.
   */
  async approve(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const job = await tx.restoreJob.findFirst({
        where: { id, organisationId: user.organisationId },
      });
      if (!job) throw new NotFoundException('restore not found');
      if (job.status !== AWAITING_APPROVAL) {
        throw new ConflictException(`restore is ${job.status}, not awaiting approval`);
      }

      const selfApproval = job.requestedById === user.userId;
      if (selfApproval && user.role !== 'OWNER') {
        throw new ForbiddenException(
          'four-eyes approval: a restore must be approved by someone other than the requester (OWNER break-glass excepted)',
        );
      }

      const approved = await tx.restoreJob.updateMany({
        where: { id, status: AWAITING_APPROVAL },
        data: {
          status: 'APPROVED',
          approvedById: user.userId,
          approvedAt: new Date(),
          selfApproved: selfApproval,
        },
      });
      if (approved.count === 0) {
        throw new ConflictException('restore was decided by another approver');
      }

      // Outbox, not a direct SQS send: the approval and its queue message
      // commit together or not at all.
      await tx.outboxEvent.create({
        data: {
          organisationId: user.organisationId,
          eventType: 'RESTORE_REQUESTED',
          payload: { restoreJobId: id },
          traceparent: currentTraceparent(),
        },
      });
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'RESTORE_APPROVED',
        resourceType: 'restore_job',
        resourceId: id,
        metadata: {
          selfApproved: selfApproval,
          requestedById: job.requestedById,
          approverRole: user.role,
        } as Prisma.InputJsonValue,
      });
      return this.toResponse(tx, id);
    });
  }

  async reject(user: SessionUser, id: string, dto: RejectRestoreDto) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const job = await tx.restoreJob.findFirst({
        where: { id, organisationId: user.organisationId },
      });
      if (!job) throw new NotFoundException('restore not found');
      if (job.status !== AWAITING_APPROVAL) {
        throw new ConflictException(`restore is ${job.status}, not awaiting approval`);
      }
      const rejected = await tx.restoreJob.updateMany({
        where: { id, status: AWAITING_APPROVAL },
        data: { status: 'REJECTED', rejectionReason: dto.reason, approvedById: user.userId },
      });
      if (rejected.count === 0) {
        throw new ConflictException('restore was decided by another approver');
      }
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'RESTORE_REJECTED',
        resourceType: 'restore_job',
        resourceId: id,
        metadata: { reason: dto.reason } as Prisma.InputJsonValue,
      });
      return this.toResponse(tx, id);
    });
  }

  /**
   * Marks a READY restore as inspected and done. Dropping the isolated target
   * is deliberately a separate, manual step: the target is the evidence, and
   * v1 does not promote it into production automatically.
   */
  async complete(user: SessionUser, id: string, dto: CompleteRestoreDto) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const job = await tx.restoreJob.findFirst({
        where: { id, organisationId: user.organisationId },
      });
      if (!job) throw new NotFoundException('restore not found');
      if (job.status !== 'READY') {
        throw new ConflictException(`restore is ${job.status}, not READY`);
      }
      await tx.restoreJob.update({
        where: { id },
        data: { status: 'COMPLETED', completedAt: new Date() },
      });
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'RESTORE_COMPLETED',
        resourceType: 'restore_job',
        resourceId: id,
        metadata: {
          note: dto.note ?? null,
          targetDatabase: job.targetDatabase,
          rtoActualMinutes: job.rtoActualMinutes,
        } as Prisma.InputJsonValue,
      });
      return this.toResponse(tx, id);
    });
  }

  async list(user: SessionUser) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const jobs = await tx.restoreJob.findMany({
        where: { organisationId: user.organisationId },
        orderBy: { requestedAt: 'desc' },
        take: 100,
      });
      return Promise.all(jobs.map((job) => this.toResponse(tx, job.id)));
    });
  }

  async get(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const job = await tx.restoreJob.findFirst({
        where: { id, organisationId: user.organisationId },
      });
      if (!job) throw new NotFoundException('restore not found');
      return this.toResponse(tx, id);
    });
  }

  private async toResponse(tx: Prisma.TransactionClient, id: string) {
    const job = await tx.restoreJob.findUniqueOrThrow({
      where: { id },
      include: {
        backupArtifact: { include: { backupJob: true } },
        checks: { orderBy: { startedAt: 'asc' } },
      },
    });
    const artifact = job.backupArtifact;
    // RPO for a restore: how old the data being restored is, measured from the
    // artifact's upload to the moment recovery was requested.
    const rpoMinutes = Math.max(
      0,
      Math.round((job.requestedAt.getTime() - artifact.uploadedAt.getTime()) / 60_000),
    );
    return {
      id: job.id,
      status: job.status,
      targetDescription: job.targetDescription,
      targetDatabase: job.targetDatabase,
      backupArtifactId: job.backupArtifactId,
      backupJobId: artifact.backupJobId,
      backupStatus: artifact.backupJob.status,
      artifact: {
        id: artifact.id,
        sha256: artifact.sha256,
        sizeBytes: Number(artifact.sizeBytes),
        engineVersion: artifact.engineVersion,
        uploadedAt: artifact.uploadedAt,
        expiresAt: artifact.expiresAt,
      },
      requestedById: job.requestedById,
      approvedById: job.approvedById,
      selfApproved: job.selfApproved,
      rejectionReason: job.rejectionReason,
      rtoTargetMinutes: job.rtoTargetMinutes,
      rtoActualMinutes: job.rtoActualMinutes,
      rpoMinutes,
      attempt: job.attempt,
      failureCategory: job.failureCategory,
      failureDetail: job.failureDetail,
      requestedAt: job.requestedAt,
      approvedAt: job.approvedAt,
      startedAt: job.startedAt,
      readyAt: job.readyAt,
      completedAt: job.completedAt,
      checks: job.checks.map((check) => ({
        id: check.id,
        method: check.method,
        status: check.status,
        report: check.report,
        startedAt: check.startedAt,
        finishedAt: check.finishedAt,
      })),
    };
  }
}
