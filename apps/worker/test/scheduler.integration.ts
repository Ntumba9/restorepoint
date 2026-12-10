/**
 * Scheduler integration check against embedded Postgres with the real
 * migrations applied.
 *
 * The scheduler's contract is "the database says what is due, and one leader
 * acts on it". This suite asserts what that promises: a due slot produces
 * exactly one queued job (plus its outbox and audit rows), a slot is never run
 * twice, downtime produces one catch-up run rather than a burst, a disabled
 * schedule or instance is skipped rather than queued, an unparseable stored
 * expression disables itself instead of wedging the loop, the next run lands on
 * the wall-clock time in the schedule's own zone, and the leader lock admits one
 * process and hands over when released.
 *
 * Run with: npx tsx apps/worker/test/scheduler.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { createPrismaClient, type PrismaClient } from '@restorepoint/database';
import { nextOccurrence, parseCron } from '@restorepoint/scheduling';
import { leaderLockKey, tryAcquireLeaderLock } from '../src/scheduler/leader-lock.js';
import { runSchedulerTick } from '../src/scheduler/run-scheduler-tick.js';

const ROOT = join(__dirname, '..', '..', '..');
const PORT = 55503;
const DATA_DIR = '/tmp/rp-pgdata-scheduler';
const DATABASE_URL = `postgresql://restorepoint:itest-fake-platform-password@localhost:${PORT}/postgres`;

const events: { event: string; fields: Record<string, unknown> }[] = [];
const log = (event: string, fields: Record<string, unknown>): void => {
  events.push({ event, fields });
};
const lastEvent = (event: string) => events.filter((entry) => entry.event === event).at(-1);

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

  try {
    const orgId = randomUUID();
    const userId = randomUUID();
    const policyId = randomUUID();
    await admin.query(
      `INSERT INTO organisations (id, name, slug, created_at, updated_at)
       VALUES ($1, 'Scheduler Org', 'scheduler-org', now(), now())`,
      [orgId],
    );
    await admin.query(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
       VALUES ($1, 'scheduler@example.com', 'Scheduler', 'not-a-real-hash', now(), now())`,
      [userId],
    );
    await admin.query(
      `INSERT INTO retention_policies (id, organisation_id, name, created_at, updated_at)
       VALUES ($1, $2, 'default', now(), now())`,
      [policyId, orgId],
    );

    const makeInstance = async (status: 'ACTIVE' | 'DISABLED'): Promise<string> => {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO database_instances
           (id, organisation_id, name, host, port, database_name, username,
            credential_secret_ref, ssl_mode, environment_tag, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'db.example.com', 5432, 'appdb', 'app',
                 'restorepoint/db-credentials/itest', 'require', 'test', $4, now(), now())`,
        [id, orgId, `instance-${id.slice(0, 8)}`, status],
      );
      return id;
    };

    // Schedules are written through Prisma, not raw SQL: these columns are
    // timestamp(3) without a zone, and Prisma serialises Date as UTC while a
    // raw pg parameter would be sent in the client's local offset. Using the
    // same writer as the application keeps the fixture honest.
    const makeSchedule = async (options: {
      instanceId: string;
      cronExpression: string;
      timezone?: string;
      nextRunAt: Date | null;
      enabled?: boolean;
    }): Promise<string> => {
      const created = await prisma.backupSchedule.create({
        data: {
          databaseInstanceId: options.instanceId,
          retentionPolicyId: policyId,
          cronExpression: options.cronExpression,
          timezone: options.timezone ?? 'UTC',
          enabled: options.enabled ?? true,
          nextRunAt: options.nextRunAt,
        },
        select: { id: true },
      });
      return created.id;
    };

    // Read back through Prisma for the same reason the fixture writes through
    // it: timestamp(3) without a zone is parsed in the client's local offset by
    // raw pg, which would make a UTC instant look two hours off in SAST.
    const scheduleRow = async (id: string) => {
      const row = await prisma.backupSchedule.findUniqueOrThrow({ where: { id } });
      return { rows: [row] };
    };
    const jobsFor = async (scheduleId: string) =>
      admin.query('SELECT * FROM backup_jobs WHERE schedule_id = $1 ORDER BY queued_at', [
        scheduleId,
      ]);

    // --- 1. A due slot runs once -------------------------------------------
    const instanceId = await makeInstance('ACTIVE');
    const slot = new Date(Date.now() - 60_000);
    const scheduleId = await makeSchedule({
      instanceId,
      cronExpression: '0 2 * * *',
      timezone: 'Africa/Johannesburg',
      nextRunAt: slot,
    });

    const first = await runSchedulerTick({ prisma, log });
    check('a due schedule runs', first.ran === 1, JSON.stringify(first));

    const jobs = await jobsFor(scheduleId);
    check('exactly one backup job queued', jobs.rowCount === 1, `n=${jobs.rowCount}`);
    const job = jobs.rows[0] ?? {};
    check('the job is marked SCHEDULED', job.trigger === 'SCHEDULED', String(job.trigger));
    check(
      'the idempotency key names the slot',
      job.idempotency_key === `schedule:${scheduleId}:${slot.toISOString()}`,
      String(job.idempotency_key),
    );
    check('the job carries the organisation', job.organisation_id === orgId);

    const outbox = await admin.query(
      `SELECT payload, published_at FROM outbox_events WHERE payload->>'backupJobId' = $1`,
      [job.id],
    );
    check('an outbox row was written for the job', outbox.rowCount === 1, `n=${outbox.rowCount}`);
    check('the outbox row is unpublished', outbox.rows[0]?.published_at === null);

    const audit = await admin.query(`SELECT action FROM audit_events WHERE resource_id = $1`, [
      job.id,
    ]);
    check(
      'an audit row records the scheduled run',
      audit.rows.some((row: { action: string }) => row.action === 'BACKUP_SCHEDULED'),
      JSON.stringify(audit.rows),
    );

    const afterFirst = (await scheduleRow(scheduleId)).rows[0] ?? {};
    check(
      'next_run_at moved into the future',
      afterFirst.nextRunAt !== null && new Date(afterFirst.nextRunAt) > new Date(),
      String(afterFirst.nextRunAt),
    );
    check(
      'last_run_at records the run',
      afterFirst.lastRunAt !== null,
      String(afterFirst.lastRunAt),
    );

    // --- 2. A second tick has nothing to do --------------------------------
    const second = await runSchedulerTick({ prisma, log });
    check('a second tick runs nothing', second.ran === 0, JSON.stringify(second));
    check('still exactly one job', (await jobsFor(scheduleId)).rowCount === 1);

    // --- 3. Catch-up after downtime is one run, not a burst ----------------
    const catchUpSlot = new Date(Date.now() - 3 * 24 * 3_600_000);
    const catchUpId = await makeSchedule({
      instanceId: await makeInstance('ACTIVE'),
      cronExpression: '0 2 * * *',
      nextRunAt: catchUpSlot,
    });
    const catchUp = await runSchedulerTick({ prisma, log });
    check('a schedule three days overdue runs once', catchUp.ran === 1, JSON.stringify(catchUp));
    check('only one catch-up job was created', (await jobsFor(catchUpId)).rowCount === 1);
    const catchUpNext = (await scheduleRow(catchUpId)).rows[0]?.nextRunAt;
    check(
      'catch-up advances to a future slot instead of replaying the backlog',
      catchUpNext !== null && new Date(catchUpNext) > new Date(),
      String(catchUpNext),
    );

    // --- 4. Disabled schedules are not due --------------------------------
    const disabledId = await makeSchedule({
      instanceId: await makeInstance('ACTIVE'),
      cronExpression: '0 2 * * *',
      nextRunAt: new Date(Date.now() - 60_000),
      enabled: false,
    });
    const disabledTick = await runSchedulerTick({ prisma, log });
    check('a disabled schedule does not run', disabledTick.ran === 0, JSON.stringify(disabledTick));
    check('a disabled schedule has no jobs', (await jobsFor(disabledId)).rowCount === 0);

    // --- 5. One active job per instance -----------------------------------
    const busyInstance = await makeInstance('ACTIVE');
    const busySchedule = await makeSchedule({
      instanceId: busyInstance,
      cronExpression: '0 2 * * *',
      nextRunAt: new Date(Date.now() - 60_000),
    });
    await admin.query(
      `INSERT INTO backup_jobs
         (id, organisation_id, database_instance_id, trigger, status, idempotency_key, queued_at)
       VALUES ($1, $2, $3, 'MANUAL', 'RUNNING', $4, now())`,
      [randomUUID(), orgId, busyInstance, `manual:${busyInstance}:${randomUUID()}`],
    );
    const busyTick = await runSchedulerTick({ prisma, log });
    check(
      'a slot is skipped while the instance has an active job',
      busyTick.skippedActiveJob === 1 && busyTick.ran === 0,
      JSON.stringify(busyTick),
    );
    check('the skipped slot queued nothing', (await jobsFor(busySchedule)).rowCount === 0);
    const busyNext = (await scheduleRow(busySchedule)).rows[0]?.nextRunAt;
    check(
      'the skipped slot still advanced next_run_at',
      busyNext !== null && new Date(busyNext) > new Date(),
      String(busyNext),
    );

    // --- 6. A disabled instance is skipped --------------------------------
    const offInstance = await makeInstance('DISABLED');
    const offSchedule = await makeSchedule({
      instanceId: offInstance,
      cronExpression: '0 2 * * *',
      nextRunAt: new Date(Date.now() - 60_000),
    });
    const offTick = await runSchedulerTick({ prisma, log });
    check(
      'a schedule on a disabled instance is skipped',
      offTick.skippedDisabledInstance === 1 && offTick.ran === 0,
      JSON.stringify(offTick),
    );
    check('the disabled instance queued nothing', (await jobsFor(offSchedule)).rowCount === 0);

    // --- 7. The same slot cannot be queued twice --------------------------
    // The first job is still queued, so park it in a terminal state: the point
    // here is the duplicate slot, not the active-job rule. Then put the slot
    // back, as a crashed leader or a handover overlap would.
    await admin.query(`UPDATE backup_jobs SET status = 'VERIFIED' WHERE schedule_id = $1`, [
      scheduleId,
    ]);
    await prisma.backupSchedule.update({ where: { id: scheduleId }, data: { nextRunAt: slot } });
    const replay = await runSchedulerTick({ prisma, log });
    check(
      'replaying an already queued slot is detected',
      replay.alreadyQueued === 1 && replay.ran === 0,
      JSON.stringify(replay),
    );
    check('the replay queued no second job', (await jobsFor(scheduleId)).rowCount === 1);
    const replayNext = (await scheduleRow(scheduleId)).rows[0]?.nextRunAt;
    check(
      'the replayed slot advanced past itself',
      replayNext !== null && new Date(replayNext) > new Date(),
      String(replayNext),
    );

    // --- 8. A stored expression that no longer parses disables itself -----
    const brokenId = await makeSchedule({
      instanceId: await makeInstance('ACTIVE'),
      cronExpression: '99 * * * *',
      nextRunAt: new Date(Date.now() - 60_000),
    });
    const brokenTick = await runSchedulerTick({ prisma, log });
    check(
      'an unparseable stored expression is reported',
      brokenTick.invalid === 1,
      JSON.stringify(brokenTick),
    );
    const broken = (await scheduleRow(brokenId)).rows[0] ?? {};
    check('it is disabled rather than retried forever', broken.enabled === false);
    check('its next_run_at is cleared', broken.nextRunAt === null);
    check(
      'the reason is logged',
      lastEvent('schedule_invalid_disabled') !== undefined,
      JSON.stringify(events.at(-1)),
    );

    // --- 9. The next run lands on the schedule's own wall clock -----------
    const nyInstance = await makeInstance('ACTIVE');
    const nySchedule = await makeSchedule({
      instanceId: nyInstance,
      cronExpression: '0 3 * * *',
      timezone: 'America/New_York',
      nextRunAt: new Date(Date.now() - 60_000),
    });
    await runSchedulerTick({ prisma, log });
    const nyNext = (await scheduleRow(nySchedule)).rows[0]?.nextRunAt;
    const nyHour = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(nyNext));
    check('the next run is 03:00 in New York', nyHour === '03:00', nyHour);
    const expected = nextOccurrence(parseCron('0 3 * * *'), {
      after: new Date(),
      timezone: 'America/New_York',
    });
    check(
      'and it is the same instant the parser computes',
      Math.abs(new Date(nyNext).getTime() - expected.getTime()) < 1000,
      `${String(nyNext)} vs ${expected.toISOString()}`,
    );

    // --- 10. Leader election ---------------------------------------------
    const key = leaderLockKey();
    check(
      'the lock key is a pair of positive int4s',
      key.every((part) => part > 0 && part < 2 ** 31),
    );
    const leader = await tryAcquireLeaderLock({ connectionString: DATABASE_URL });
    check('a worker can become the leader', leader !== null);
    const follower = await tryAcquireLeaderLock({ connectionString: DATABASE_URL });
    check('a second worker does not lead while the first holds the lock', follower === null);
    await leader?.release();
    const promoted = await tryAcquireLeaderLock({ connectionString: DATABASE_URL });
    check('releasing the lock hands leadership over', promoted !== null);
    await promoted?.release();
    const unreachable = await tryAcquireLeaderLock({
      connectionString: `postgresql://restorepoint:wrong@localhost:${PORT}/postgres`,
    });
    check('an unreachable database means this worker does not lead', unreachable === null);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
    await admin.end().catch(() => undefined);
    await pg.stop();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
