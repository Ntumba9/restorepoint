/**
 * Development seed: one organisation, one OWNER user, one example database
 * instance. Idempotent by slug/email. Local development only - the password
 * hash below is for the literal password "restorepoint-dev-password" and must
 * never be used outside local development.
 *
 * Run with: DATABASE_URL=... npx tsx packages/database/prisma/seed.ts
 */
import { createPrismaClient } from '../src';

const DEV_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$gqmyhxyNuQDpDkw7eAuJWg$ibeO+5GGsmRalvYCTeTaEllqBChVlaT8bQ3+v5chjbg';

async function main(): Promise<void> {
  const prisma = createPrismaClient();
  try {
    const organisation = await prisma.organisation.upsert({
      where: { slug: 'dev-org' },
      update: {},
      create: { name: 'Development Org', slug: 'dev-org' },
    });
    const user = await prisma.user.upsert({
      where: { email: 'dev@restorepoint.local' },
      update: {},
      create: {
        email: 'dev@restorepoint.local',
        name: 'Dev Owner',
        passwordHash: DEV_PASSWORD_HASH,
      },
    });
    await prisma.membership.upsert({
      where: { organisationId_userId: { organisationId: organisation.id, userId: user.id } },
      update: {},
      create: { organisationId: organisation.id, userId: user.id, role: 'OWNER' },
    });
    await prisma.databaseInstance.upsert({
      where: { organisationId_name: { organisationId: organisation.id, name: 'example-postgres' } },
      update: {},
      create: {
        organisationId: organisation.id,
        name: 'example-postgres',
        host: 'localhost',
        databaseName: 'example',
        username: 'example_user',
        credentialSecretRef: 'restorepoint/db-credentials/dev/example-postgres',
        environmentTag: 'development',
      },
    });
    console.log('Seed complete: dev-org / dev@restorepoint.local / example-postgres');
  } finally {
    await prisma.$disconnect();
  }
}

void main();
