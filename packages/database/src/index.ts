import { PrismaClient, Prisma } from '@prisma/client';

export * from '@prisma/client';
export { Prisma };
export { buildTargetSsl, loadTargetCa, pgSslEnv } from './target-tls';
export type { TargetSslMode, TargetSslOptions } from './target-tls';
export {
  assertTargetHostAllowed,
  checkAddress,
  resolveTargetHost,
  TargetHostRejected,
} from './target-host';
export type { HostPolicyOptions, ResolvedTargetHost } from './target-host';

/**
 * Single PrismaClient per process. Application code never constructs its own.
 */
export function createPrismaClient(databaseUrl?: string): PrismaClient {
  return new PrismaClient({
    datasources: databaseUrl ? { db: { url: databaseUrl } } : undefined,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export interface RequestContext {
  organisationId: string;
  userId: string;
}

/**
 * Runs `fn` inside a transaction with the row-level-security context set. The
 * settings are transaction-local (`set_config(..., true)`), so they cannot
 * leak into another request on the same connection. If the context is not
 * set, every RLS policy matches nothing and the query returns zero rows -
 * forgetting this call fails closed.
 */
export async function withOrganisationContext<T>(
  prisma: PrismaClient,
  context: RequestContext,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.organisation_id', ${context.organisationId}, true)`;
    await tx.$executeRaw`SELECT set_config('app.user_id', ${context.userId}, true)`;
    return fn(tx);
  });
}

/**
 * Audit writer. Append-only by role grants (the application role has no
 * UPDATE/DELETE on audit_events). Called inside the same transaction as the
 * action it records, so an action and its audit row commit or roll back
 * together.
 */
export async function writeAuditEvent(
  tx: Prisma.TransactionClient,
  event: {
    organisationId?: string;
    actorUserId?: string;
    actorType?: 'USER' | 'SYSTEM';
    action: string;
    resourceType?: string;
    resourceId?: string;
    metadata?: Prisma.InputJsonValue;
    ipAddress?: string;
  },
): Promise<void> {
  await tx.auditEvent.create({
    data: {
      organisationId: event.organisationId ?? null,
      actorUserId: event.actorUserId ?? null,
      actorType: event.actorType ?? 'USER',
      action: event.action,
      resourceType: event.resourceType ?? null,
      resourceId: event.resourceId ?? null,
      metadata: event.metadata ?? Prisma.JsonNull,
      ipAddress: event.ipAddress ?? null,
    },
  });
}
