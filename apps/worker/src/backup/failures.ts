import { classifyAwsError } from '@restorepoint/aws';

/**
 * Failure categories recorded on backup_jobs, per docs/backup-lifecycle.md.
 * The retry policy: retryable categories are re-driven with exponential
 * backoff up to max_attempts; permanent categories fail the job immediately.
 */

export type FailureCategory =
  | 'SOURCE_UNREACHABLE'
  | 'SOURCE_AUTH_FAILED'
  | 'PG_DUMP_VERSION_MISMATCH'
  | 'DUMP_ERROR'
  | 'UPLOAD_ERROR'
  | 'COMMIT_ERROR'
  | 'WORKER_LOST';

export interface ClassifiedFailure {
  category: FailureCategory;
  retryable: boolean;
  detail: string;
}

export function classifyFailure(error: unknown): ClassifiedFailure {
  const err = error as { name?: string; code?: string; message?: string; $metadata?: unknown };
  const name = err?.name ?? '';
  const code = err?.code ?? '';
  const message = (err?.message ?? String(error)).slice(0, 500);

  // Network-level source database failures: retry per the retry table.
  if (['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND', 'ECONNRESET'].includes(code)) {
    return { category: 'SOURCE_UNREACHABLE', retryable: true, detail: `${code}: ${message}` };
  }
  // Postgres authentication failure (SQLSTATE 28P01): retrying cannot fix a
  // wrong password, so this is permanent.
  if (code === '28P01' || /password authentication failed/.test(message)) {
    return { category: 'SOURCE_AUTH_FAILED', retryable: false, detail: message };
  }
  // Database or role does not exist on the source (SQLSTATE 3D000 / 28000):
  // permanent, no backup can ever succeed against them.
  if (code === '3D000' || code === '28000') {
    return { category: 'DUMP_ERROR', retryable: false, detail: message };
  }
  // A host that policy refuses will never become reachable by retrying.
  if (name === 'TargetHostRejected') {
    return { category: 'SOURCE_UNREACHABLE', retryable: false, detail: message };
  }
  if (name === 'PgDumpVersionMismatch') {
    return { category: 'PG_DUMP_VERSION_MISMATCH', retryable: false, detail: message };
  }
  // A dump stopped at its deadline will not finish any faster on a retry.
  if (name === 'PgDumpAborted') {
    return { category: 'DUMP_ERROR', retryable: false, detail: message };
  }
  if (name === 'PgDumpFailed') {
    return { category: 'DUMP_ERROR', retryable: false, detail: message };
  }
  // AWS SDK errors: permanent 4xx vs retryable throttling/5xx.
  const awsKind = classifyAwsError(error);
  if (name.endsWith('Exception') || name === 'AccessDenied' || err?.$metadata !== undefined) {
    return {
      category: 'UPLOAD_ERROR',
      retryable: awsKind === 'retryable',
      detail: `${name}: ${message}`,
    };
  }
  // Everything else (database commit errors, bugs) is retryable up to
  // max_attempts; the failure category stays honest that we do not know.
  return { category: 'COMMIT_ERROR', retryable: true, detail: message };
}

const MAX_BACKOFF_MS = 15 * 60 * 1000;

/** Backoff per the retry table: base * 2^(attempt-1), capped, plus jitter. */
export function retryBackoffMs(
  baseMs: number,
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(baseMs * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
  return exponential + Math.floor(random() * 1000);
}
