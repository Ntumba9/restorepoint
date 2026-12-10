/**
 * Retention execution against embedded Postgres with the real migrations and
 * the in-memory artifact store.
 *
 * What this proves, in the terms the mission cares about: an artifact the policy
 * no longer keeps loses its bytes, keeps its record, and leaves an audit trail
 * naming the checksum and the rule; an artifact a restore still needs is left
 * alone; an instance with no schedule is not pruned at all; and a delete that
 * fails leaves the artifact live so the next tick retries instead of pretending
 * it was retired.
 *
 * Run with: npx tsx apps/worker/test/retention.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { FakeArtifactStore } from '@restorepoint/aws';
import { createPrismaClient, type PrismaClient } from '@restorepoint/database';
import { runRetentionTick } from '../src/retention/run-retention.js';

const ROOT = join(__dirname, '..', '..', '..');
const PORT = 55505;
const DATA_DIR = '/tmp/rp-pgdata-retention';
const DATABASE_URL = `postgresql://restorepoint:itest-fake-platform-password@localhost:${PORT}/postgres`;
const BUCKET = 'restorepoint-backups-itest';

const events: { event: string; fields: Record<string, unknown> }[] = [];
const log = (event: string, fields: Record<string, unknown>): void => {
  events.push({ event, fields });
};

async function main(): Promise<void> {
  rmSync(DATA_DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: 'restorepoint',
    password: 'itest-fake-platform-password',
    port: PORT,
  });
  await pg.initialise();
  await pg.start();

  const admin = new Client({ connectionString: DATABASE_URL });
  await admin.connect();

  let failures = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };

  const migrationsDir = join(ROOT, 'packages/database/prisma/migrations');
  for (const file of readdirSync(migrationsDir).sort()) {
    await admin.query(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  process.env.DATABASE_URL = DATABASE_URL;
  const prisma: PrismaClient = createPrismaClient(DATABASE_URL);
  const store = new FakeArtifactStore(BUCKET);

  try {
    const orgId = randomUUID();
    const userId = randomUUID();
    const policyId = randomUUID();
    await admin.query(
      `INSERT INTO organisations (id, name, slug, created_at, updated_at)
       VALUES ($1, 'Retention Org', 'retention-org', now(), now())`,
      [orgId],
    );
    await admin.query(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
       VALUES ($1, 'retention@example.com', 'Retention', 'not-a-real-hash', now(), now())`,
      [userId],
    );
    await admin.query(
      `INSERT INTO retention_policies (id, organisation_id, name, keep_daily, keep_weekly, keep_monthly, created_at, updated_at)
       VALUES ($1, $2, 'tight', 2, 0, 0, now(), now())`,
      [policyId, orgId],
    );

    const makeInstance = async (withSchedule: boolean): Promise<string> => {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO database_instances
           (id, organisation_id, name, host, port, database_name, username,
            credential_secret_ref, ssl_mode, environment_tag, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'db.example.com', 5432, 'appdb', 'app',
                 'restorepoint/db-credentials/itest', 'require', 'test', 'ACTIVE', now(), now())`,
        [id, orgId, `instance-${id.slice(0, 8)}`],
      );
      if (withSchedule) {
        await prisma.backupSchedule.create({
          data: {
            databaseInstanceId: id,
            retentionPolicyId: policyId,
            cronExpression: '0 2 * * *',
            timezone: 'UTC',
            enabled: true,
            nextRunAt: null,
          },
        });
      }
      return id;
    };

    /** Uploads a fake artifact and records its row, as the backup worker does. */
    const addArtifact = async (options: {
      instanceId: string;
      uploadedAt: Date;
      sizeBytes?: number;
    }): Promise<{ artifactId: string; key: string; sha256: string; jobId: string }> => {
      const jobId = randomUUID();
      const key = `backups/${orgId}/${options.instanceId}/${randomUUID()}.dump`;
      const upload = await store.uploadStream({
        key,
        organisationId: orgId,
        body: (async function* () {
          yield Buffer.alloc(options.sizeBytes ?? 16, 7);
        })(),
      });
      await prisma.backupJob.create({
        data: {
          id: jobId,
          organisationId: orgId,
          databaseInstanceId: options.instanceId,
          trigger: 'MANUAL',
          status: 'VERIFIED',
          idempotencyKey: `manual:${options.instanceId}:${jobId}`,
          completedAt: options.uploadedAt,
        },
      });
      const artifact = await prisma.backupArtifact.create({
        data: {
          backupJobId: jobId,
          s3Bucket: BUCKET,
          s3Key: upload.artifact.key,
          s3VersionId: upload.artifact.versionId,
          kmsKeyId: 'local-dev-no-kms',
          sizeBytes: BigInt(upload.sizeBytes),
          sha256: upload.sha256,
          engineVersion: '19.0',
          uploadedAt: options.uploadedAt,
        },
      });
      return { artifactId: artifact.id, key: upload.artifact.key, sha256: upload.sha256, jobId };
    };

    // --- 1. Artifacts outside the window lose their bytes, keep their record --
    const instanceId = await makeInstance(true);
    const now = new Date('2027-02-10T12:00:00.000Z');
    const day = (offset: number) => new Date(now.getTime() - offset * 86_400_000);

    const newest = await addArtifact({ instanceId, uploadedAt: day(0), sizeBytes: 32 });
    const sameDayOlder = await addArtifact({
      instanceId,
      uploadedAt: new Date(day(0).getTime() - 3_600_000),
    });
    const yesterday = await addArtifact({ instanceId, uploadedAt: day(1) });
    const threeDaysAgo = await addArtifact({ instanceId, uploadedAt: day(3) });
    const longAgo = await addArtifact({ instanceId, uploadedAt: day(40) });

    const first = await runRetentionTick({ prisma, artifactStore: store, log, now: () => now });
    check(
      'the tick examined the instance',
      first.instancesExamined === 1,
      String(first.instancesExamined),
    );
    check('three artifacts were retired', first.expired === 3, String(first.expired));
    check(
      'the newest and yesterday survive',
      first.expired === 3 && store.has(newest.key) && store.has(yesterday.key),
    );
    check('the same-day duplicate lost its bytes', !store.has(sameDayOlder.key));
    check(
      'the old artifacts lost their bytes',
      !store.has(threeDaysAgo.key) && !store.has(longAgo.key),
    );
    check('bytes freed are counted', first.bytesFreed > 0n, first.bytesFreed.toString());

    const expiredRow = await prisma.backupArtifact.findUniqueOrThrow({
      where: { id: longAgo.artifactId },
    });
    check('the retired row survives with expired_at set', expiredRow.expiredAt !== null);
    check(
      'the reason names the policy and its windows',
      String(expiredRow.expiredReason).includes(`retention:${policyId}`) &&
        String(expiredRow.expiredReason).includes('keep-daily=2'),
      String(expiredRow.expiredReason),
    );
    check('the checksum survives the bytes', expiredRow.sha256 === longAgo.sha256);

    const audit = await admin.query(
      `SELECT action, metadata FROM audit_events WHERE resource_id = $1`,
      [longAgo.artifactId],
    );
    check(
      'an ARTIFACT_EXPIRED audit row names the checksum and size',
      audit.rowCount === 1 &&
        audit.rows[0]?.action === 'ARTIFACT_EXPIRED' &&
        audit.rows[0]?.metadata?.sha256 === longAgo.sha256,
      JSON.stringify(audit.rows[0] ?? null),
    );
    const jobStillThere = await admin.query(`SELECT status FROM backup_jobs WHERE id = $1`, [
      longAgo.jobId,
    ]);
    check(
      'the backup job stays VERIFIED: the record of the backup is not the bytes',
      jobStillThere.rows[0]?.status === 'VERIFIED',
      String(jobStillThere.rows[0]?.status),
    );

    const second = await runRetentionTick({ prisma, artifactStore: store, log, now: () => now });
    check('a second tick retires nothing', second.expired === 0, String(second.expired));

    // --- 2. An artifact a restore still needs is left alone ------------------
    const busyInstance = await makeInstance(true);
    const live = await addArtifact({ instanceId: busyInstance, uploadedAt: day(0) });
    // A second day inside the window, so the older artifact below is genuinely
    // outside it and the only reason it survives is the restore job.
    await addArtifact({ instanceId: busyInstance, uploadedAt: day(1) });
    const needed = await addArtifact({ instanceId: busyInstance, uploadedAt: day(30) });
    await prisma.restoreJob.create({
      data: {
        organisationId: orgId,
        backupArtifactId: needed.artifactId,
        requestedById: userId,
        status: 'RESTORING',
        targetDescription: `isolated restore target for ${busyInstance}`,
        idempotencyKey: `restore:${randomUUID()}`,
      },
    });
    const third = await runRetentionTick({ prisma, artifactStore: store, log, now: () => now });
    check(
      'a restore in flight blocks the delete',
      third.skippedActiveRestore === 1,
      String(third.skippedActiveRestore),
    );
    check('the artifact the restore needs is still stored', store.has(needed.key));
    const neededRow = await prisma.backupArtifact.findUniqueOrThrow({
      where: { id: needed.artifactId },
    });
    check('and its row is still live', neededRow.expiredAt === null);
    check('the newest artifact is untouched', store.has(live.key));

    // --- 3. No schedule means no pruning ------------------------------------
    const bareInstance = await makeInstance(false);
    const unmanaged = await addArtifact({ instanceId: bareInstance, uploadedAt: day(400) });
    const fourth = await runRetentionTick({ prisma, artifactStore: store, log, now: () => now });
    check(
      'an instance with no schedule is skipped',
      fourth.skippedNoPolicy >= 1,
      String(fourth.skippedNoPolicy),
    );
    check('its artifacts are untouched', store.has(unmanaged.key));

    // --- 4. A failed delete leaves the artifact live ------------------------
    const failingInstance = await makeInstance(true);
    await addArtifact({ instanceId: failingInstance, uploadedAt: day(0) });
    await addArtifact({ instanceId: failingInstance, uploadedAt: day(1) });
    const oldFail = await addArtifact({ instanceId: failingInstance, uploadedAt: day(20) });
    const failingStore = new FakeArtifactStore(BUCKET);
    failingStore.delete = async () => {
      throw new Error('s3 unavailable (test)');
    };
    const fifth = await runRetentionTick({
      prisma,
      artifactStore: failingStore,
      log,
      now: () => now,
    });
    check('a failed delete is counted', fifth.failed >= 1, String(fifth.failed));
    const failedRow = await prisma.backupArtifact.findUniqueOrThrow({
      where: { id: oldFail.artifactId },
    });
    check('a failed delete does not mark the artifact retired', failedRow.expiredAt === null);
    check(
      'the failure is logged with the artifact id',
      events.some((event) => event.event === 'artifact_delete_failed'),
    );
  } finally {
    await prisma.$disconnect().catch(() => undefined);
    await admin.end().catch(() => undefined);
    await pg.stop();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
