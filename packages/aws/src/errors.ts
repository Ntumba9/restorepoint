/**
 * Failure classification for AWS calls. The worker's retry policy keys off
 * this: retryable failures are re-driven with backoff, permanent ones fail
 * the job immediately. Classification is conservative - unknown errors are
 * retryable up to the job's max attempts, never silently permanent.
 */
export type FailureKind = 'retryable' | 'permanent';

const PERMANENT_AWS_ERROR_NAMES = new Set([
  'AccessDeniedException',
  'AccessDenied',
  'NoSuchBucket',
  'NoSuchKey',
  'InvalidBucketName',
  'KMSInvalidStateException',
  'NotFoundException', // Secrets Manager: secret does not exist
  'InvalidRequestException',
  'ValidationException',
  'QueueDoesNotExist',
  'AWS.SimpleQueueService.NonExistentQueue',
]);

export function classifyAwsError(error: unknown): FailureKind {
  const name = (error as { name?: string } | null)?.name ?? '';
  if (PERMANENT_AWS_ERROR_NAMES.has(name)) return 'permanent';
  // HTTP 4xx from S3/SQS that we did not enumerate is still permanent:
  // retrying a request the service rejected as malformed changes nothing.
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429) {
    return 'permanent';
  }
  return 'retryable';
}
