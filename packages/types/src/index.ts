/**
 * Shared domain types. These mirror the lifecycle contracts in
 * docs/backup-lifecycle.md and docs/restoration-lifecycle.md; the queue
 * payloads below are the contract between the API (producer) and workers
 * (consumers), versioned together in this package.
 */

export type Role = 'OWNER' | 'ADMIN' | 'OPERATOR' | 'VIEWER';

export type BackupJobStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'UPLOADING'
  | 'VERIFYING'
  | 'VERIFIED'
  | 'FAILED'
  | 'EXPIRED'
  | 'QUARANTINED';

export type RestoreJobStatus =
  | 'REQUESTED'
  | 'APPROVED'
  | 'REJECTED'
  | 'PROVISIONING'
  | 'VERIFYING_SOURCE'
  | 'RESTORING'
  | 'VERIFYING_RESTORE'
  | 'READY'
  | 'COMPLETED'
  | 'FAILED';

export type VerificationStatus = 'RUNNING' | 'PASSED' | 'FAILED';

export type BackupTrigger = 'MANUAL' | 'SCHEDULED' | 'RETRY';

/** Failure categories recorded on jobs; used for metrics and alerting. */
export type FailureCategory =
  | 'SOURCE_UNREACHABLE'
  | 'SIZE_BUDGET_EXCEEDED'
  | 'DUMP_ERROR'
  | 'UPLOAD_ERROR'
  | 'CHECKSUM_MISMATCH'
  | 'ARCHIVE_INVALID'
  | 'METADATA_INCONSISTENT'
  | 'ARTIFACT_MISSING'
  | 'SOURCE_ARTIFACT_CORRUPT'
  | 'TARGET_UNAVAILABLE'
  | 'RESTORE_ERROR'
  | 'RESTORE_VERIFICATION_MISMATCH';

export interface BackupJobPayload {
  jobId: string;
  organisationId: string;
  databaseInstanceId: string;
  trigger: BackupTrigger;
  idempotencyKey: string;
}

export interface VerificationJobPayload {
  verificationRunId: string;
  backupJobId: string;
  organisationId: string;
  artifact: {
    bucket: string;
    key: string;
    versionId: string;
    expectedSha256: string;
  };
}

export interface RestoreJobPayload {
  restoreJobId: string;
  organisationId: string;
  backupArtifactId: string;
  idempotencyKey: string;
}
