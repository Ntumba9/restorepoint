/**
 * Restore failure taxonomy. Categories are recorded on the job so an operator
 * (and Phase 10 alerting) can tell "the artifact is broken" from "the target
 * could not be provisioned" from "the restore ran but the data did not check
 * out" without reading worker logs.
 */
export type RestoreFailureCategory =
  | 'ARTIFACT_NOT_VERIFIED'
  | 'ARTIFACT_MISSING'
  | 'SOURCE_ARTIFACT_CORRUPT'
  | 'TARGET_UNAVAILABLE'
  | 'RESTORE_ERROR'
  | 'RESTORE_VERIFICATION_MISMATCH'
  | 'RESTORE_READ_ERROR';

export class RestoreFailure extends Error {
  override name = 'RestoreFailure';
  constructor(
    public readonly category: RestoreFailureCategory,
    public readonly detail: string,
    public readonly retryable = false,
  ) {
    super(`${category}: ${detail}`);
  }
}

/** A target database that could not be created or reached is worth retrying. */
export class TargetUnavailable extends RestoreFailure {
  override name = 'TargetUnavailable';
  constructor(detail: string) {
    super('TARGET_UNAVAILABLE', detail, true);
  }
}

/** Reading the artifact back from storage failed (network, throttling). */
export class RestoreReadError extends RestoreFailure {
  override name = 'RestoreReadError';
  constructor(detail: string) {
    super('RESTORE_READ_ERROR', detail, true);
  }
}

export class ArtifactNotVerified extends RestoreFailure {
  override name = 'ArtifactNotVerified';
  constructor(detail: string) {
    super('ARTIFACT_NOT_VERIFIED', detail, false);
  }
}

export class ArtifactMissing extends RestoreFailure {
  override name = 'ArtifactMissing';
  constructor(detail: string) {
    super('ARTIFACT_MISSING', detail, false);
  }
}

export class SourceArtifactCorrupt extends RestoreFailure {
  override name = 'SourceArtifactCorrupt';
  constructor(detail: string) {
    super('SOURCE_ARTIFACT_CORRUPT', detail, false);
  }
}

export class RestoreError extends RestoreFailure {
  override name = 'RestoreError';
  constructor(detail: string) {
    super('RESTORE_ERROR', detail, false);
  }
}

export class RestoreVerificationMismatch extends RestoreFailure {
  override name = 'RestoreVerificationMismatch';
  constructor(detail: string) {
    super('RESTORE_VERIFICATION_MISMATCH', detail, false);
  }
}

export interface ClassifiedRestoreFailure {
  category: RestoreFailureCategory;
  detail: string;
  retryable: boolean;
}

/**
 * Maps anything thrown during a restore onto a category. An unexpected error
 * is treated as a restore error, not a retryable read: retrying a restore that
 * failed for an unknown reason wastes a target and hides the real cause.
 */
export function classifyRestoreFailure(error: unknown): ClassifiedRestoreFailure {
  if (error instanceof RestoreFailure) {
    return { category: error.category, detail: error.detail, retryable: error.retryable };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { category: 'RESTORE_ERROR', detail: message, retryable: false };
}
