import { Injectable, NotFoundException } from '@nestjs/common';
import { withOrganisationContext } from '@restorepoint/database';
import { SessionUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class OrganisationsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Organisation reads run inside withOrganisationContext so the RLS policy
   * enforces the same boundary as the application code. Defence in depth:
   * even if a query bug dropped its WHERE clause, Postgres would still hide
   * other organisations' rows.
   */
  async getCurrent(user: SessionUser) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const organisation = await tx.organisation.findUnique({
        where: { id: user.organisationId },
        select: { id: true, name: true, slug: true, createdAt: true },
      });
      if (!organisation) throw new NotFoundException('organisation not found');
      return { ...organisation, role: user.role };
    });
  }

  /**
   * Storage usage for the current organisation: artifact count and bytes,
   * plus a per-instance breakdown. Read from the platform database (the
   * artifact ledger), not from S3 calls, so it is free and instant.
   */
  async getStorage(user: SessionUser) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const jobs = await tx.backupJob.findMany({
        where: { organisationId: user.organisationId, artifact: { isNot: null } },
        select: {
          databaseInstanceId: true,
          databaseInstance: { select: { name: true } },
          artifact: { select: { sizeBytes: true, uploadedAt: true } },
        },
      });
      let totalBytes = 0;
      const byInstance = new Map<string, { name: string; artifacts: number; bytes: number }>();
      for (const job of jobs) {
        if (!job.artifact) continue;
        const size = Number(job.artifact.sizeBytes);
        totalBytes += size;
        const entry = byInstance.get(job.databaseInstanceId) ?? {
          name: job.databaseInstance.name,
          artifacts: 0,
          bytes: 0,
        };
        entry.artifacts += 1;
        entry.bytes += size;
        byInstance.set(job.databaseInstanceId, entry);
      }
      return {
        totalArtifacts: jobs.length,
        totalBytes,
        byInstance: [...byInstance.entries()].map(([id, entry]) => ({
          databaseInstanceId: id,
          ...entry,
        })),
      };
    });
  }

  async listMembers(user: SessionUser) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const members = await tx.membership.findMany({
        where: { organisationId: user.organisationId },
        include: { user: { select: { id: true, email: true, name: true } } },
        orderBy: { createdAt: 'asc' },
      });
      return members.map((m) => ({
        userId: m.user.id,
        email: m.user.email,
        name: m.user.name,
        role: m.role,
        since: m.createdAt,
      }));
    });
  }
}
