import { z } from 'zod';

/**
 * Environment contract for the API and workers. Every variable the platform
 * uses is declared here and in .env.example; anything missing or malformed
 * fails fast at boot instead of surfacing as a runtime surprise.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(3001),
  WEB_BASE_URL: z.string().url().default('http://localhost:3000'),

  DATABASE_URL: z
    .string()
    .default('postgresql://restorepoint:restorepoint@localhost:5432/restorepoint'),

  AWS_REGION: z.string().default('eu-west-1'),
  // LocalStack endpoint for local development; must be unset in production so
  // the SDK uses real AWS endpoints. http(s) only: the SDK rejects anything
  // else, and `z.string().url()` alone would accept `localhost:4566`, which
  // parses as a URL with the scheme `localhost`.
  AWS_ENDPOINT_URL: z
    .string()
    .url()
    .refine((value) => /^https?:\/\//.test(value), 'AWS_ENDPOINT_URL must be an http(s) URL')
    .optional(),

  BACKUP_BUCKET_NAME: z.string().default('restorepoint-backups-dev'),
  BACKUP_KMS_KEY_ARN: z.string().optional(),

  SQS_BACKUP_QUEUE_URL: z.string().optional(),
  SQS_RESTORE_QUEUE_URL: z.string().optional(),
  SQS_VERIFICATION_QUEUE_URL: z.string().optional(),

  DB_CREDENTIALS_SECRET_PREFIX: z.string().default('restorepoint/db-credentials/'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  // Authentication rate limit: attempts per client (and per account) inside
  // the window. In-memory per API task, so the aggregate is max x task count.
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),

  WORKER_ROLE: z.enum(['backup', 'verification', 'restore']).optional(),

  // 'aws' uses real AWS endpoints (or LocalStack when AWS_ENDPOINT_URL is
  // set); 'fake' uses the in-memory implementations for dev and tests.
  AWS_DRIVER: z.enum(['aws', 'fake']).default('aws'),
  // Path to the pg_dump binary. Must match the source server's major version;
  // the pre-flight check enforces this and fails the job when it does not.
  PG_DUMP_BIN: z.string().default('pg_dump'),
  // pg_restore binary used by the verification worker for `--list` structure
  // checks. Must match the source server's major version, like pg_dump.
  PG_RESTORE_BIN: z.string().default('pg_restore'),
  // Optional PEM bundle used to verify customer database certificates when an
  // instance is registered with sslMode=verify-full. Unset means the system
  // trust store is used; a path that cannot be read fails the process at the
  // point of use rather than silently downgrading verification.
  TARGET_CA_PEM_PATH: z.string().optional(),
  // Registered database hosts may not resolve to loopback, link-local, cloud
  // metadata or (by default) private addresses. Set to true only in a
  // deployment that peers into a customer network on purpose.
  ALLOW_PRIVATE_DATABASE_HOSTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  // The in-worker scheduler loop. It runs inside the backup worker role and
  // elects one leader through a Postgres advisory lock, so N worker tasks
  // produce one loop that acts. Set SCHEDULER_ENABLED=false to run a worker
  // fleet with scheduling handled elsewhere.
  SCHEDULER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  SCHEDULER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  // The retention loop runs in the backup worker role, leader-elected the same
  // way the scheduler is. It retires artifacts the schedule's policy no longer
  // keeps; a tick is a scan, so an hour is frequent enough.
  RETENTION_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  RETENTION_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(3_600_000),
  // A verification that keeps failing to read the artifact is retried this
  // many times before the job is failed.
  VERIFICATION_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  // Restore targets are provisioned as throwaway databases, never on the
  // source database itself. In production these point at a restore-only
  // instance (docs/restoration-lifecycle.md); when unset the worker provisions
  // on the same server as the source, which is the documented dev behaviour.
  RESTORE_TARGET_HOST: z.string().optional(),
  RESTORE_TARGET_PORT: z.coerce.number().int().positive().optional(),
  RESTORE_TARGET_USERNAME: z.string().optional(),
  RESTORE_TARGET_PASSWORD_SECRET_REF: z.string().optional(),
  RESTORE_TARGET_MAINTENANCE_DB: z.string().default('postgres'),
  // Prefix for per-restore databases, e.g. rp_restore_<job>.
  RESTORE_TARGET_PREFIX: z.string().default('rp_restore_'),
  // A restore whose target cannot be provisioned is retried this many times.
  RESTORE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(2),
  // Job-level ceiling for a restore; a restore that exceeds it fails instead
  // of holding the target open forever.
  RESTORE_TIMEOUT_MINUTES: z.coerce.number().int().positive().default(120),
  // Heartbeat cadence while a job runs; a job with no heartbeat for
  // BACKUP_STALE_AFTER_MS is treated as crashed and re-driven.
  BACKUP_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  BACKUP_STALE_AFTER_MS: z.coerce.number().int().positive().default(90_000),
  // Hard ceiling on a single backup job. A dump that reaches it is stopped and
  // the job fails permanently instead of holding a worker forever.
  BACKUP_JOB_TIMEOUT_MINUTES: z.coerce.number().int().positive().default(240),
  // How long a child process the worker started (pg_dump) gets between SIGTERM
  // and SIGKILL when the worker stops it. Bounds how long a shutdown can wait
  // for a dump that ignores the polite request.
  BACKUP_CHILD_KILL_GRACE_MS: z.coerce.number().int().positive().default(5_000),
  // How long a worker waits for its in-flight job after SIGTERM before it
  // exits anyway, so a rolling deploy cannot hang on a wedged job.
  WORKER_DRAIN_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  // Retry backoff: base * 2^(attempt-1), capped at 15 minutes, per
  // docs/backup-lifecycle.md.
  BACKUP_RETRY_BASE_MS: z.coerce.number().int().positive().default(30_000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2_000),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  LOG_FORMAT: z.enum(['json', 'pretty']).default('json'),
  // CloudWatch namespace the embedded metric format lines are published under.
  METRICS_NAMESPACE: z.string().min(1).default('RestorePoint'),
  // How often a worker emits its heartbeat and its queue depth and age. The
  // heartbeat alarm is set to miss three in a row before it fires, so this
  // interval is the resolution of "is this worker alive" and of nothing else.
  WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  // How often the recovery-point age and restore-target signals are recomputed.
  // They are database queries, so this is deliberately slow: a minute-scale
  // value would be load without being information.
  HEALTH_SIGNAL_INTERVAL_MS: z.coerce.number().int().positive().default(900_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}
