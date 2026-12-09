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
  // the SDK uses real AWS endpoints.
  AWS_ENDPOINT_URL: z.string().url().optional(),

  BACKUP_BUCKET_NAME: z.string().default('restorepoint-backups-dev'),
  BACKUP_KMS_KEY_ARN: z.string().optional(),

  SQS_BACKUP_QUEUE_URL: z.string().optional(),
  SQS_RESTORE_QUEUE_URL: z.string().optional(),
  SQS_VERIFICATION_QUEUE_URL: z.string().optional(),

  DB_CREDENTIALS_SECRET_PREFIX: z.string().default('restorepoint/db-credentials/'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),

  WORKER_ROLE: z.enum(['backup', 'verification', 'restore']).optional(),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  LOG_FORMAT: z.enum(['json', 'pretty']).default('json'),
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
