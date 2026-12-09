import { loadEnv } from '@restorepoint/config';
import { createPrismaClient } from '@restorepoint/database';
import { buildAwsDrivers } from './aws.js';
import { runBackupJob } from './backup/run-backup-job.js';
import { recoverStaleJobs } from './backup/recovery.js';
import { publishPendingOutboxEvents } from './outbox/dispatcher.js';

/**
 * Backup worker process. Three loops share one process in Phase 4:
 *   dispatcher: outbox -> SQS
 *   poller:     SQS -> runBackupJob
 *   sweeper:    stale-heartbeat recovery
 * The verification and restore roles land in Phases 6 and 7 and deliberately
 * do not pretend to consume their queues yet.
 */

const log = (event: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ level: 'info', event, ...fields }));

const env = loadEnv(process.env);

if (!env.WORKER_ROLE) {
  console.error('WORKER_ROLE is required: backup | verification | restore');
  process.exit(1);
}

if (env.WORKER_ROLE !== 'backup') {
  console.log(
    JSON.stringify({
      level: 'info',
      msg: `worker role ${env.WORKER_ROLE} lands in a later phase; not consuming its queue`,
    }),
  );
  process.exit(0);
}

const prisma = createPrismaClient();
const drivers = buildAwsDrivers(env);
const deps = { prisma, ...drivers, env, log };

let stopping = false;
process.on('SIGINT', () => (stopping = true));
process.on('SIGTERM', () => (stopping = true));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function dispatcherLoop(): Promise<void> {
  while (!stopping) {
    try {
      await publishPendingOutboxEvents(deps);
    } catch (error) {
      log('dispatcher_error', { error: String(error) });
    }
    await sleep(env.OUTBOX_POLL_INTERVAL_MS);
  }
}

async function sweeperLoop(): Promise<void> {
  while (!stopping) {
    try {
      await recoverStaleJobs(prisma, env.BACKUP_STALE_AFTER_MS, log);
    } catch (error) {
      log('sweeper_error', { error: String(error) });
    }
    await sleep(env.BACKUP_STALE_AFTER_MS);
  }
}

async function pollerLoop(): Promise<void> {
  while (!stopping) {
    let messages;
    try {
      messages = await deps.backupQueue.receive(1, 5);
    } catch (error) {
      log('poll_error', { error: String(error) });
      await sleep(2_000);
      continue;
    }
    for (const message of messages) {
      try {
        const outcome = await runBackupJob(deps, message);
        log('job_outcome', { jobId: message.payload.backupJobId, outcome });
      } catch (error) {
        log('job_error', { jobId: message.payload.backupJobId, error: String(error) });
      }
    }
  }
}

async function main(): Promise<void> {
  log('worker_started', { role: env.WORKER_ROLE, driver: env.AWS_DRIVER });
  await Promise.all([dispatcherLoop(), sweeperLoop(), pollerLoop()]);
  await prisma.$disconnect();
}

void main();
