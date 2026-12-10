import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Client } from 'pg';
import { loadEnv } from '@restorepoint/config';
import {
  buildTargetSsl,
  loadTargetCa,
  Prisma,
  resolveTargetHost,
  TargetHostRejected,
  withOrganisationContext,
  writeAuditEvent,
} from '@restorepoint/database';
import type { ResolvedTargetHost } from '@restorepoint/database';
import { SessionUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { AWS_DRIVERS } from '../aws/aws.module';
import type { AwsDrivers } from '../aws/drivers';
import { RegisterDatabaseInstanceDto } from './dto';

export interface ConnectionCheckResult {
  ok: boolean;
  engineVersion?: string;
  error?: string;
}

/**
 * Proves a database is reachable with the supplied credentials. Used at
 * registration and by the re-check endpoint. The password is used here and
 * handed to the secret store; it is never persisted in the platform database.
 */
export async function checkConnection(target: {
  host: string;
  port: number;
  databaseName: string;
  username: string;
  password: string;
  sslMode: string;
  caPem?: string;
  /** Pinned address; the host above stays the identity for TLS. */
  address?: string;
}): Promise<ConnectionCheckResult> {
  const client = new Client({
    host: target.address ?? target.host,
    port: target.port,
    user: target.username,
    password: target.password,
    database: target.databaseName,
    ssl: buildTargetSsl(target.sslMode, target.caPem, target.host),
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    await client.query('SELECT 1');
    const version = await client.query('SHOW server_version');
    return { ok: true, engineVersion: String(version.rows[0]?.server_version ?? 'unknown') };
  } catch (error) {
    return { ok: false, error: (error as Error).message.slice(0, 300) };
  } finally {
    await client.end().catch(() => undefined);
  }
}

@Injectable()
export class DatabaseInstancesService {
  private readonly env = loadEnv(process.env);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(AWS_DRIVERS) private readonly aws: AwsDrivers,
  ) {}

  /**
   * Applies the registered-host policy: no loopback, link-local, metadata or
   * private addresses unless the deployment opts in. Runs before the
   * connection check so a refused host is never dialled.
   */
  private async resolveHost(host: string): Promise<ResolvedTargetHost> {
    try {
      return await resolveTargetHost(host, {
        allowPrivate: this.env.ALLOW_PRIVATE_DATABASE_HOSTS,
      });
    } catch (error) {
      if (error instanceof TargetHostRejected) throw new BadRequestException(error.message);
      throw error;
    }
  }

  async register(user: SessionUser, dto: RegisterDatabaseInstanceDto) {
    const pinned = await this.resolveHost(dto.host);
    const check = await checkConnection({
      ...dto,
      address: pinned.address,
      caPem: loadTargetCa(this.env.TARGET_CA_PEM_PATH),
    });
    const secretName = `${this.env.DB_CREDENTIALS_SECRET_PREFIX}${user.organisationId}/${dto.name}`;
    // Credentials go to the secret store first; if the database write below
    // fails, the orphaned secret is deleted again so nothing half-registers.
    const secretRef = await this.aws.secretStore.putDatabaseCredentials(secretName, dto.password);
    try {
      return await withOrganisationContext(this.prisma.db, user, async (tx) => {
        const instance = await tx.databaseInstance.create({
          data: {
            organisationId: user.organisationId,
            name: dto.name,
            host: dto.host,
            port: dto.port,
            databaseName: dto.databaseName,
            username: dto.username,
            credentialSecretRef: secretRef,
            sslMode: dto.sslMode,
            environmentTag: dto.environmentTag,
            status: check.ok ? 'ACTIVE' : 'UNREACHABLE',
            lastConnectionCheckAt: new Date(),
            lastConnectionError: check.ok ? null : check.error,
          },
        });
        await writeAuditEvent(tx, {
          organisationId: user.organisationId,
          actorUserId: user.userId,
          action: 'INSTANCE_REGISTERED',
          resourceType: 'database_instance',
          resourceId: instance.id,
          metadata: {
            name: dto.name,
            host: dto.host,
            port: dto.port,
            connectionCheck: check.ok ? 'ACTIVE' : 'UNREACHABLE',
          } as Prisma.InputJsonValue,
        });
        return this.toResponse(instance, check);
      });
    } catch (error) {
      await this.aws.secretStore.deleteSecret(secretRef).catch(() => undefined);
      if ((error as { code?: string }).code === 'P2002') {
        throw new ConflictException(`an instance named '${dto.name}' already exists`);
      }
      throw error;
    }
  }

  async list(user: SessionUser) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const instances = await tx.databaseInstance.findMany({
        where: { organisationId: user.organisationId },
        orderBy: { createdAt: 'asc' },
      });
      return instances.map((instance) => this.toResponse(instance));
    });
  }

  async get(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const instance = await tx.databaseInstance.findFirst({
        where: { id, organisationId: user.organisationId },
      });
      if (!instance) throw new NotFoundException('database instance not found');
      return this.toResponse(instance);
    });
  }

  async recheck(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const instance = await tx.databaseInstance.findFirst({
        where: { id, organisationId: user.organisationId },
      });
      if (!instance) throw new NotFoundException('database instance not found');
      const password = await this.aws.secretStore.getDatabaseCredentials(
        instance.credentialSecretRef,
      );
      const pinned = await this.resolveHost(instance.host);
      const check = await checkConnection({
        ...instance,
        password,
        address: pinned.address,
        caPem: loadTargetCa(this.env.TARGET_CA_PEM_PATH),
      });
      const updated = await tx.databaseInstance.update({
        where: { id: instance.id },
        data: {
          status: check.ok ? 'ACTIVE' : 'UNREACHABLE',
          lastConnectionCheckAt: new Date(),
          lastConnectionError: check.ok ? null : check.error,
        },
      });
      await writeAuditEvent(tx, {
        organisationId: user.organisationId,
        actorUserId: user.userId,
        action: 'INSTANCE_CONNECTION_CHECKED',
        resourceType: 'database_instance',
        resourceId: instance.id,
        metadata: { result: check.ok ? 'ACTIVE' : 'UNREACHABLE' } as Prisma.InputJsonValue,
      });
      return this.toResponse(updated, check);
    });
  }

  /**
   * Recovery point objective for one instance, counted from VERIFIED backups
   * only: a backup that exists but never verified does not reduce the gap
   * since the last restorable point.
   */
  async rpo(user: SessionUser, id: string) {
    return withOrganisationContext(this.prisma.db, user, async (tx) => {
      const instance = await tx.databaseInstance.findFirst({
        where: { id, organisationId: user.organisationId },
        select: { id: true, name: true },
      });
      if (!instance) throw new NotFoundException('database instance not found');

      // A verified job whose artifact retention has retired is history, not a
      // recovery point: the bytes are gone, so it must not answer "when could we
      // recover to".
      const lastVerified = await tx.backupJob.findFirst({
        where: { databaseInstanceId: id, status: 'VERIFIED', artifact: { expiredAt: null } },
        orderBy: { completedAt: 'desc' },
        select: { id: true, completedAt: true },
      });
      const verifiedBackups = await tx.backupJob.count({
        where: { databaseInstanceId: id, status: 'VERIFIED', artifact: { expiredAt: null } },
      });
      const expiredBackups = await tx.backupArtifact.count({
        where: {
          expiredAt: { not: null },
          backupJob: { databaseInstanceId: id },
        },
      });
      const unverifiedBackups = await tx.backupJob.count({
        where: {
          databaseInstanceId: id,
          status: { in: ['VERIFYING', 'QUARANTINED', 'FAILED'] },
        },
      });
      const lastVerifiedAt = lastVerified?.completedAt ?? null;
      return {
        databaseInstanceId: instance.id,
        name: instance.name,
        lastVerifiedBackupAt: lastVerifiedAt,
        lastVerifiedBackupId: lastVerified?.id ?? null,
        ageSeconds: lastVerifiedAt
          ? Math.floor((Date.now() - lastVerifiedAt.getTime()) / 1000)
          : null,
        verifiedBackups,
        expiredBackups,
        unverifiedOrFailedBackups: unverifiedBackups,
        // Honest framing: with no verified backup there is no recovery point.
        recoveryPointAvailable: lastVerifiedAt !== null,
      };
    });
  }

  private toResponse(
    instance: {
      id: string;
      name: string;
      engine: string;
      host: string;
      port: number;
      databaseName: string;
      username: string;
      sslMode: string;
      environmentTag: string;
      status: string;
      lastConnectionCheckAt: Date | null;
      lastConnectionError: string | null;
      createdAt: Date;
    },
    check?: ConnectionCheckResult,
  ) {
    return {
      id: instance.id,
      name: instance.name,
      engine: instance.engine,
      host: instance.host,
      port: instance.port,
      databaseName: instance.databaseName,
      username: instance.username,
      sslMode: instance.sslMode,
      environmentTag: instance.environmentTag,
      status: instance.status,
      lastConnectionCheckAt: instance.lastConnectionCheckAt,
      lastConnectionError: instance.lastConnectionError,
      createdAt: instance.createdAt,
      ...(check ? { connectionCheck: check } : {}),
    };
  }
}
