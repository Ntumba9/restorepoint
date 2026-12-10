import { loadEnv } from '@restorepoint/config';
import type { JobQueue } from '@restorepoint/aws';
import { createLogger, parseTraceparent } from '@restorepoint/observability';
import { type HeartbeatQueue, startHeartbeat } from './signals/heartbeat.js';
import { emitHealthSignals } from './signals/health.js';
import { createPrismaClient } from '@restorepoint/database';
import { buildAwsDrivers } from './aws.js';
import { runBackupJob } from './backup/run-backup-job.js';
import { startStaleJobScanner } from './backup/stale-scanner.js';
import { publishPendingOutboxEvents } from './outbox/dispatcher.js';
import { runVerification } from './verification/run-verification.js';
import { runRestore } from './restore/run-restore-job.js';
import { recoverStaleRestores } from './restore/recovery.js';
import { startDrainGuard } from './lifecycle.js';
import { stopAllManagedChildren } from './process/managed-child.js';
import { tryAcquireLeaderLock, type LeaderLock } from './scheduler/leader-lock.js';
import { runSchedulerTick } from './scheduler/run-scheduler-tick.js';
import { runRetentionTick } from './retention/run-retention.js';

/**
 * Worker process. One role per process, chosen with WORKER_ROLE:
 *   backup       - outbox dispatcher, backup queue poller, stale-job sweeper,
 *                  the scheduler loop and the retention loop (both
 *                  leader-elected, see below)
 *   verification - outbox dispatcher, verification queue poller
 *   restore      - outbox dispatcher, restore queue poller, stale-restore sweeper
 * The dispatcher runs in whichever role owns a queue's consumer, so an
 * outbox row is only published by a process that can also consume it.
 */

const env = loadEnv(process.env);

/**
 * One logger for the process, from the shared package: LOG_LEVEL is enforced
 * here (it used to be a variable nothing read), every line carries the service
 * and the role, and a field named password, token or connectionString is
 * redacted before it reaches stdout.
 */
const logger = createLogger({
  service: 'worker',
  role: env.WORKER_ROLE ?? 'unassigned',
  level: env.LOG_LEVEL,
  format: env.LOG_FORMAT,
  namespace: env.METRICS_NAMESPACE,
});
const log = (event: string, fields: Record<string, unknown>): void => logger.info(event, fields);

if (!env.WORKER_ROLE) {
  console.error('WORKER_ROLE is required: backup | verification | restore');
  process.exit(1);
}

const prisma = createPrismaClient();
const drivers = buildAwsDrivers(env);

/**
 * Leadership is reported as a field on the heartbeat, not as a dimension: which
 * task leads changes during a deploy, and a dimension that changes turns one
 * alarm into a series of them.
 */
const leaderState = { scheduler: false, retention: false };

/** The queues each role consumes, under the fixed label the metric carries. */
const heartbeatQueues: Record<string, HeartbeatQueue[]> = {
  backup: [{ name: 'backup', queue: drivers.backupQueue as unknown as JobQueue<unknown> }],
  verification: [
    { name: 'verification', queue: drivers.verificationQueue as unknown as JobQueue<unknown> },
  ],
  restore: [{ name: 'restore', queue: drivers.restoreQueue as unknown as JobQueue<unknown> }],
};

/**
 * The heartbeat starts before the loops and keeps ticking until shutdown. Its
 * absence is the alarm: a worker that dies, wedges or loses its database stops
 * emitting, and that is the only signal that catches a silent stop.
 */
const stopHeartbeat = startHeartbeat(
  {
    log: logger,
    role: env.WORKER_ROLE,
    queues: heartbeatQueues[env.WORKER_ROLE] ?? [],
    intervalMs: env.WORKER_HEARTBEAT_INTERVAL_MS,
    ...(env.WORKER_ROLE === 'backup'
      ? { leading: () => leaderState.scheduler || leaderState.retention }
      : {}),
  },
  () => stopping,
);

let stopping = false;
let cancelDrain: (() => void) | undefined;

/**
 * SIGTERM stops the loops from receiving new messages. The job already in hand
 * is awaited, so a deploy cannot leave a half-written artifact, but the wait is
 * bounded: past WORKER_DRAIN_TIMEOUT_MS the process ends the child processes it
 * started (pg_dump gets SIGTERM, then SIGKILL after the grace period) and then
 * exits, rather than leaving a dump running with no owner or letting the
 * orchestrator kill it later.
 */
const beginShutdown = (signal: string): void => {
  if (stopping) {
    log('worker_shutdown_repeated', { signal });
    return;
  }
  stopping = true;
  log('worker_stopping', { signal, drainTimeoutMs: env.WORKER_DRAIN_TIMEOUT_MS });
  stopHeartbeat();
  cancelDrain = startDrainGuard({
    timeoutMs: env.WORKER_DRAIN_TIMEOUT_MS,
    onExpire: () => {
      void stopAllManagedChildren(env.BACKUP_CHILD_KILL_GRACE_MS)
        .catch((error: unknown) => log('worker_child_stop_error', { error: String(error) }))
        .finally(() => process.exit(1));
    },
    log,
  });
};
process.on('SIGINT', () => beginShutdown('SIGINT'));
process.on('SIGTERM', () => beginShutdown('SIGTERM'));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type JobLog = (event: string, fields: Record<string, unknown>) => void;

/**
 * The job's logger, bound to the trace of the request that queued it. A line
 * from this worker and the API line that caused it then share one trace id, so
 * an incident is one log search rather than four. A message without a trace, or
 * with a malformed one, keeps the plain logger: a made-up id would join
 * unrelated work.
 */
function withMessageTrace<T extends { log: JobLog }>(
  deps: T,
  message: { traceparent?: string },
): T {
  const trace = parseTraceparent(message.traceparent);
  if (!trace) return deps;
  const scoped = logger.child({ traceId: trace.traceId });
  return { ...deps, log: (event, fields) => scoped.info(event, fields) };
}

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

/**
 * The scheduler loop. Every backup worker runs it; exactly one of them leads,
 * elected by a Postgres advisory lock, and the rest poll for the lock. Losing
 * the connection means losing the lock, so the loop drops back to follower and
 * re-elects rather than believing it still leads.
 */
async function schedulerLoop(): Promise<void> {
  let leader: LeaderLock | null = null;
  let announced: 'leader' | 'follower' | null = null;

  while (!stopping) {
    if (!leader) {
      leader = await tryAcquireLeaderLock({
        connectionString: env.DATABASE_URL,
        onLost: () => {
          log('scheduler_leader_lost', {});
          leader = null;
          announced = null;
          leaderState.scheduler = false;
        },
      });
      if (leader) {
        if (announced !== 'leader') log('scheduler_leader_acquired', {});
        announced = 'leader';
        leaderState.scheduler = true;
      } else if (announced !== 'follower') {
        log('scheduler_follower', { pollIntervalMs: env.SCHEDULER_POLL_INTERVAL_MS });
        announced = 'follower';
      }
    }

    if (leader) {
      try {
        const result = await runSchedulerTick({ prisma, log });
        if (result.ran > 0 || result.skippedActiveJob > 0 || result.invalid > 0) {
          log('scheduler_tick', { ...result });
        }
      } catch (error) {
        log('scheduler_error', { error: String(error) });
      }
    }

    await sleep(env.SCHEDULER_POLL_INTERVAL_MS);
  }

  await leader?.release();
}

/**
 * The retention loop. Same election as the scheduler, a different lock name, so
 * a fleet runs one pruner without coupling pruning to firing.
 */
async function retentionLoop(): Promise<void> {
  let leader: LeaderLock | null = null;
  let announced: 'leader' | 'follower' | null = null;

  while (!stopping) {
    if (!leader) {
      leader = await tryAcquireLeaderLock({
        connectionString: env.DATABASE_URL,
        name: 'restorepoint:retention',
        onLost: () => {
          log('retention_leader_lost', {});
          leader = null;
          announced = null;
          leaderState.retention = false;
        },
      });
      if (leader) {
        if (announced !== 'leader') log('retention_leader_acquired', {});
        announced = 'leader';
        leaderState.retention = true;
      } else if (announced !== 'follower') {
        log('retention_follower', { pollIntervalMs: env.RETENTION_POLL_INTERVAL_MS });
        announced = 'follower';
      }
    }

    if (leader) {
      try {
        const result = await runRetentionTick({
          prisma,
          artifactStore: drivers.artifactStore,
          log,
        });
        if (result.expired > 0 || result.failed > 0) {
          log('retention_tick', {
            ...result,
            bytesFreed: result.bytesFreed.toString(),
          });
        }
      } catch (error) {
        log('retention_error', { error: String(error) });
      }
    }

    await sleep(env.RETENTION_POLL_INTERVAL_MS);
  }

  await leader?.release();
}

/**
 * Recovery-point age and restore-target signals. Leader-elected on the same
 * pattern as the scheduler and the pruner: these numbers describe the platform,
 * not the process, so one worker reporting them is enough.
 */
async function healthLoop(): Promise<void> {
  let leader: LeaderLock | null = null;

  while (!stopping) {
    if (!leader) {
      leader = await tryAcquireLeaderLock({
        connectionString: env.DATABASE_URL,
        name: 'restorepoint:health',
        onLost: () => {
          log('health_leader_lost', {});
          leader = null;
        },
      });
    }
    if (leader) {
      try {
        await emitHealthSignals({ prisma, log: logger });
      } catch (error) {
        log('health_signals_error', { error: String(error) });
      }
    }
    await sleep(env.HEALTH_SIGNAL_INTERVAL_MS);
  }

  await leader?.release();
}

async function backupLoops(): Promise<void> {
  const deps = { prisma, ...drivers, env, log };
  // The real stale-job loop: one pass per BACKUP_STALE_AFTER_MS, surviving its
  // own errors, and stopping when the process is asked to stop.
  const sweeper = startStaleJobScanner({
    prisma,
    staleAfterMs: env.BACKUP_STALE_AFTER_MS,
    intervalMs: env.BACKUP_STALE_AFTER_MS,
    log,
    shouldStop: () => stopping,
  }).done;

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
          const outcome = await runBackupJob(withMessageTrace(deps, message), message);
          log('job_outcome', { jobId: message.payload.backupJobId, outcome });
        } catch (error) {
          log('job_error', { jobId: message.payload.backupJobId, error: String(error) });
        }
      }
    }
  })();

  const scheduler = env.SCHEDULER_ENABLED ? schedulerLoop() : Promise.resolve();
  const retention = env.RETENTION_ENABLED ? retentionLoop() : Promise.resolve();
  const health = healthLoop();
  await Promise.all([dispatcherLoop(), sweeper, poller, scheduler, retention, health]);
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
          const outcome = await runVerification(withMessageTrace(deps, message), message);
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
          const outcome = await runRestore(withMessageTrace(deps, message), message);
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
