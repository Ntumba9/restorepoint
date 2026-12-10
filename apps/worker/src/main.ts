import { loadEnv } from '@restorepoint/config';
import { createPrismaClient } from '@restorepoint/database';
import { buildAwsDrivers } from './aws.js';
import { runBackupJob } from './backup/run-backup-job.js';
import { recoverStaleJobs } from './backup/recovery.js';
import { publishPendingOutboxEvents } from './outbox/dispatcher.js';
import { runVerification } from './verification/run-verification.js';
import { runRestore } from './restore/run-restore-job.js';
import { recoverStaleRestores } from './restore/recovery.js';
import { startDrainGuard } from './lifecycle.js';

/**
 * Worker process. One role per process, chosen with WORKER_ROLE:
 *   backup       - outbox dispatcher, backup queue poller, stale-job sweeper
 *   verification - outbox dispatcher, verification queue poller
 *   restore      - outbox dispatcher, restore queue poller, stale-restore sweeper
 * The dispatcher runs in whichever role owns a queue's consumer, so an
 * outbox row is only published by a process that can also consume it.
 */

const log = (event: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ level: 'info', event, ...fields }));

const env = loadEnv(process.env);

if (!env.WORKER_ROLE) {
  console.error('WORKER_ROLE is required: backup | verification | restore');
  process.exit(1);
}

const prisma = createPrismaClient();
const drivers = buildAwsDrivers(env);

let stopping = false;
let cancelDrain: (() => void) | undefined;

/**
 * SIGTERM stops the loops from receiving new messages. The job already in hand
 * is awaited, so a deploy cannot leave a half-written artifact, but the wait is
 * bounded: past WORKER_DRAIN_TIMEOUT_MS the process exits rather than letting
 * the orchestrator kill it later.
 */
const beginShutdown = (signal: string): void => {
  if (stopping) {
    log('worker_shutdown_repeated', { signal });
    return;
  }
  stopping = true;
  log('worker_stopping', { signal, drainTimeoutMs: env.WORKER_DRAIN_TIMEOUT_MS });
  cancelDrain = startDrainGuard({
    timeoutMs: env.WORKER_DRAIN_TIMEOUT_MS,
    onExpire: () => process.exit(1),
    log,
  });
};
process.on('SIGINT', () => beginShutdown('SIGINT'));
process.on('SIGTERM', () => beginShutdown('SIGTERM'));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function dispatcherLoop(): Promise<void> {
  while (!stopping) {
    try {
      await publishPendingOutboxEvents({ prisma, ...drivers, log });
    } catch (error) {
      log('dispatcher_error', { error: String(error) });
    }
    await sleep(env.OUTBOX_POLL_INTERVAL_MS);
  }
}

async function backupLoops(): Promise<void> {
  const deps = { prisma, ...drivers, env, log };
  const sweeper = (async () => {
    while (!stopping) {
      try {
        await recoverStaleJobs(prisma, env.BACKUP_STALE_AFTER_MS, log);
      } catch (error) {
        log('sweeper_error', { error: String(error) });
      }
      await sleep(env.BACKUP_STALE_AFTER_MS);
    }
  })();

  const poller = (async () => {
    while (!stopping) {
      let messages;
      try {
        messages = await drivers.backupQueue.receive(1, 5);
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
  })();

  await Promise.all([dispatcherLoop(), sweeper, poller]);
}

async function verificationLoops(): Promise<void> {
  const deps = { prisma, ...drivers, env, log };
  const poller = (async () => {
    while (!stopping) {
      let messages;
      try {
        messages = await drivers.verificationQueue.receive(1, 5);
      } catch (error) {
        log('verification_poll_error', { error: String(error) });
        await sleep(2_000);
        continue;
      }
      for (const message of messages) {
        try {
          const outcome = await runVerification(deps, message);
          log('verification_outcome', { jobId: message.payload.backupJobId, outcome });
        } catch (error) {
          log('verification_error', {
            jobId: message.payload.backupJobId,
            error: String(error),
          });
        }
      }
    }
  })();

  await Promise.all([dispatcherLoop(), poller]);
}

async function restoreLoops(): Promise<void> {
  const deps = { prisma, ...drivers, env, log };
  const sweeper = (async () => {
    while (!stopping) {
      try {
        await recoverStaleRestores(prisma, env.BACKUP_STALE_AFTER_MS, log);
      } catch (error) {
        log('restore_sweeper_error', { error: String(error) });
      }
      await sleep(env.BACKUP_STALE_AFTER_MS);
    }
  })();

  const poller = (async () => {
    while (!stopping) {
      let messages;
      try {
        messages = await drivers.restoreQueue.receive(1, 5);
      } catch (error) {
        log('restore_poll_error', { error: String(error) });
        await sleep(2_000);
        continue;
      }
      for (const message of messages) {
        try {
          const outcome = await runRestore(deps, message);
          log('restore_outcome', { restoreJobId: message.payload.restoreJobId, outcome });
        } catch (error) {
          log('restore_error', {
            restoreJobId: message.payload.restoreJobId,
            error: String(error),
          });
        }
      }
    }
  })();

  await Promise.all([dispatcherLoop(), sweeper, poller]);
}

async function main(): Promise<void> {
  log('worker_started', { role: env.WORKER_ROLE, driver: env.AWS_DRIVER });
  if (env.WORKER_ROLE === 'backup') {
    await backupLoops();
  } else if (env.WORKER_ROLE === 'verification') {
    await verificationLoops();
  } else {
    await restoreLoops();
  }
  cancelDrain?.();
  log('worker_drained', {});
  await prisma.$disconnect();
}

void main();
