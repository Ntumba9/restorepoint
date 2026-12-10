import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, withOrganisationContext, writeAuditEvent } from '@restorepoint/database';
import { CronError, nextOccurrence, parseCron, TimezoneError } from '@restorepoint/scheduling';
import { SessionUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { CreateRetentionPolicyDto, CreateScheduleDto, UpdateScheduleDto } from './dto';

interface ScheduleRow {
  id: string;
  databaseInstanceId: string;
  retentionPolicyId: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Backup schedules. Two rules run through everything here:
 *
 * 1. An expression and its zone are validated at write time, so a row the
 *    scheduler cannot run never reaches the table. `next_run_at` is computed
 *    here and is the database's answer to "when is this due".
 * 2. The API owns intent; the worker owns execution. Nothing in this service
 *    fires a backup, and nothing in the worker changes what a schedule means.
 */
@Injectable()
export class SchedulesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Validates both fields and returns the first instant this schedule is due. */
  private firstRun(cronExpression: string, timezone: string, enabled: boolean): Date | null {
    if (!enabled) return null;
    try {
      const spec = parseCron(cronExpression);
      return nextOccurrence(spec, { after: new Date(), timezone });
    } catch (error) {
      if (error instanceof CronError || error instanceof TimezoneError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private async retentionPolicyId(
    tx: Prisma.TransactionClient,
    organisationId: string,
    requested?: string,
  ): Promise<string> {
    if (requested) {
      const policy = await tx.retentionPolicy.findFirst({
        where: { id: requested, organisationId },
        select: { id: true },
      });
      if (!policy) throw new NotFoundException('retention policy not found');
      return policy.id;
    }
    const existing = await tx.retentionPolicy.findFirst({
      where: { organisationId, name: 'default' },
      select: { id: true },
    });
    if (existing) return existing.id;
    const created = await tx.retentionPolicy.create({
      data: { organisationId, name: 'default' },
      select: { id: true },
    });
    return created.id;
  }

  async create(user: SessionUser, instanceId: string, dto: CreateScheduleDto) {
    const enabled = dto.enabled ?? true;
    const nextRunAt = this.firstRun(dto.cronExpression, dto.timezone, enabled);

    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const instance = await tx.databaseInstance.findFirst({
        where: { id: instanceId, organisationId: user.organisationId },
        select: { id: true, status: true },
      });
      if (!instance) throw new NotFoundException('database instance not found');
      if (instance.status === 'DISABLED') {
        throw new UnprocessableEntityException('database instance is disabled');
      }

      const retentionPolicyId = await this.retentionPolicyId(
        tx,
        user.organisationId,
        dto.retentionPolicyId,
      );
      const schedule = await tx.backupSchedule.create({
        data: {
          databaseInstanceId: instanceId,
          retentionPolicyId,
          cronExpression: dto.cronExpression.trim(),
          timezone: dto.timezone,
          enabled,
          nextRunAt,
        },
      });
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'SCHEDULE_CREATED',
        resourceType: 'backup_schedule',
        resourceId: schedule.id,
        metadata: {
          instanceId,
          cronExpression: schedule.cronExpression,
          timezone: schedule.timezone,
          enabled,
        } as Prisma.InputJsonValue,
      });
      return this.toResponse(schedule);
    });
  }

  async list(user: SessionUser, instanceId: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const instance = await tx.databaseInstance.findFirst({
        where: { id: instanceId, organisationId: user.organisationId },
        select: { id: true },
      });
      if (!instance) throw new NotFoundException('database instance not found');
      const schedules = await tx.backupSchedule.findMany({
        where: { databaseInstanceId: instanceId },
        orderBy: { createdAt: 'asc' },
      });
      return schedules.map((schedule) => this.toResponse(schedule));
    });
  }

  async get(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const schedule = await this.findOwned(tx, user.organisationId, id);
      return this.toResponse(schedule);
    });
  }

  async update(user: SessionUser, id: string, dto: UpdateScheduleDto) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const existing = await this.findOwned(tx, user.organisationId, id);

      const cronExpression = dto.cronExpression?.trim() ?? existing.cronExpression;
      const timezone = dto.timezone ?? existing.timezone;
      const enabled = dto.enabled ?? existing.enabled;
      const changed = {
        cronExpression: cronExpression !== existing.cronExpression,
        timezone: timezone !== existing.timezone,
        enabled: enabled !== existing.enabled,
      };

      // Recompute whenever the meaning of the schedule changed, so next_run_at
      // always answers "when is this due next" for the current definition.
      const timingChanged = changed.cronExpression || changed.timezone || changed.enabled;
      const nextRunAt = timingChanged
        ? this.firstRun(cronExpression, timezone, enabled)
        : existing.nextRunAt;

      const retentionPolicyId = dto.retentionPolicyId
        ? await this.retentionPolicyId(tx, user.organisationId, dto.retentionPolicyId)
        : existing.retentionPolicyId;

      const updated = await tx.backupSchedule.update({
        where: { id },
        data: { cronExpression, timezone, enabled, nextRunAt, retentionPolicyId },
      });

      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'SCHEDULE_UPDATED',
        resourceType: 'backup_schedule',
        resourceId: id,
        metadata: {
          changed: Object.entries(changed)
            .filter(([, value]) => value)
            .map(([key]) => key),
          cronExpression,
          timezone,
          enabled,
        } as Prisma.InputJsonValue,
      });
      return this.toResponse(updated);
    });
  }

  async remove(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      await this.findOwned(tx, user.organisationId, id);
      try {
        await tx.backupSchedule.delete({ where: { id } });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
          // Backup jobs keep a reference to the schedule that produced them, and
          // deleting history to tidy up a schedule is the wrong trade.
          throw new ConflictException(
            'this schedule has backup jobs; disable it instead of deleting it',
          );
        }
        throw error;
      }
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'SCHEDULE_DELETED',
        resourceType: 'backup_schedule',
        resourceId: id,
      });
      return { deleted: true };
    });
  }

  async listRetentionPolicies(user: SessionUser) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const policies = await tx.retentionPolicy.findMany({
        where: { organisationId: user.organisationId },
        orderBy: { createdAt: 'asc' },
      });
      return policies.map((policy) => ({
        id: policy.id,
        name: policy.name,
        keepDaily: policy.keepDaily,
        keepWeekly: policy.keepWeekly,
        keepMonthly: policy.keepMonthly,
        glacierAfterDays: policy.glacierAfterDays,
      }));
    });
  }

  async createRetentionPolicy(user: SessionUser, dto: CreateRetentionPolicyDto) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const name = dto.name ?? 'default';
      const existing = await tx.retentionPolicy.findFirst({
        where: { organisationId: user.organisationId, name },
        select: { id: true },
      });
      if (existing) {
        throw new ConflictException(`a retention policy named "${name}" already exists`);
      }
      const policy = await tx.retentionPolicy.create({
        data: {
          organisationId: user.organisationId,
          name,
          keepDaily: dto.keepDaily ?? 7,
          keepWeekly: dto.keepWeekly ?? 4,
          keepMonthly: dto.keepMonthly ?? 6,
        },
      });
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'RETENTION_POLICY_CREATED',
        resourceType: 'retention_policy',
        resourceId: policy.id,
        metadata: { name } as Prisma.InputJsonValue,
      });
      return {
        id: policy.id,
        name: policy.name,
        keepDaily: policy.keepDaily,
        keepWeekly: policy.keepWeekly,
        keepMonthly: policy.keepMonthly,
        glacierAfterDays: policy.glacierAfterDays,
      };
    });
  }

  private async findOwned(
    tx: Prisma.TransactionClient,
    organisationId: string,
    id: string,
  ): Promise<ScheduleRow> {
    const schedule = await tx.backupSchedule.findFirst({
      where: { id, databaseInstance: { organisationId } },
    });
    if (!schedule) throw new NotFoundException('backup schedule not found');
    return schedule;
  }

  private toResponse(schedule: ScheduleRow) {
    return {
      id: schedule.id,
      databaseInstanceId: schedule.databaseInstanceId,
      retentionPolicyId: schedule.retentionPolicyId,
      cronExpression: schedule.cronExpression,
      timezone: schedule.timezone,
      enabled: schedule.enabled,
      nextRunAt: schedule.nextRunAt,
      lastRunAt: schedule.lastRunAt,
      createdAt: schedule.createdAt,
      updatedAt: schedule.updatedAt,
    };
  }
}
