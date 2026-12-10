/**
 * Verification failure categories, per docs/backup-lifecycle.md section 6.
 *
 * The important asymmetry: a backup that fails verification is not a
 * transient problem. Retrying a CHECKSUM_MISMATCH re-reads the same corrupt
 * bytes, so these are permanent and the artifact is quarantined instead.
 * Only failures reading the object back (network, throttling, 5xx) are
 * retryable, and they are retried a bounded number of times.
 */
export type VerificationFailureCategory =
  | 'CHECKSUM_MISMATCH'
  | 'ARCHIVE_INVALID'
  | 'METADATA_INCONSISTENT'
  | 'ARTIFACT_MISSING'
  | 'VERIFICATION_READ_ERROR';

export interface ClassifiedVerificationFailure {
  category: VerificationFailureCategory;
  retryable: boolean;
  detail: string;
}

export class ChecksumMismatch extends Error {
  override name = 'ChecksumMismatch';
}

export class MetadataInconsistent extends Error {
  override name = 'MetadataInconsistent';
}

export class ArtifactMissing extends Error {
  override name = 'ArtifactMissing';
}

const RETRYABLE_NETWORK_CODES = [
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'ECONNRESET',
  'EPIPE',
];

export function classifyVerificationFailure(error: unknown): ClassifiedVerificationFailure {
  const err = error as {
    name?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const name = err?.name ?? '';
  const code = err?.code ?? '';
  const message = (err?.message ?? String(error)).slice(0, 500);

  if (name === 'ChecksumMismatch') {
    return { category: 'CHECKSUM_MISMATCH', retryable: false, detail: message };
  }
  if (name === 'MetadataInconsistent') {
    return { category: 'METADATA_INCONSISTENT', retryable: false, detail: message };
  }
  if (name === 'ArtifactMissing' || name === 'NoSuchKey' || name === 'NotFound') {
    return { category: 'ARTIFACT_MISSING', retryable: false, detail: message };
  }
  if (name === 'PgRestoreFailed') {
    return { category: 'ARCHIVE_INVALID', retryable: false, detail: message };
  }
  if (RETRYABLE_NETWORK_CODES.includes(code)) {
    return { category: 'VERIFICATION_READ_ERROR', retryable: true, detail: `${code}: ${message}` };
  }
  const status = err?.$metadata?.httpStatusCode;
  if (typeof status === 'number' && (status >= 500 || status === 429)) {
    return {
      category: 'VERIFICATION_READ_ERROR',
      retryable: true,
      detail: `${name} ${status}: ${message}`,
    };
  }
  // Anything unclassified is retryable a bounded number of times rather than
  // silently passing or being written off: an unknown read error is not
  // evidence that the backup is bad.
  return { category: 'VERIFICATION_READ_ERROR', retryable: true, detail: `${name}: ${message}` };
}
