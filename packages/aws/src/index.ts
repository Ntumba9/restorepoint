/**
 * AWS access boundaries. Application code never constructs AWS SDK clients;
 * it depends on these interfaces. Implementations:
 *  - real AWS SDK clients (wired in Phases 4-5, verified against AWS in Phase 8);
 *  - LocalStack-targeted clients for local dev (same SDK, different endpoint);
 *  - in-memory fakes for unit tests.
 *
 * The interfaces are intentionally small. Methods get added when a phase
 * needs them, not in anticipation.
 */

export interface ArtifactRef {
  bucket: string;
  key: string;
  versionId: string;
}

export interface CompletedUpload {
  artifact: ArtifactRef;
  sizeBytes: number;
  /** SHA-256 hex digest computed incrementally over the uploaded bytes. */
  sha256: string;
}

export interface ArtifactStore {
  /**
   * Streams an artifact to storage, computing its checksum during the
   * upload. Callers must not buffer whole backups in memory.
   */
  uploadStream(params: {
    key: string;
    organisationId: string;
    body: AsyncIterable<Uint8Array>;
    kmsKeyArn?: string;
  }): Promise<CompletedUpload>;

  /** Streams an object back out for verification (full re-read). */
  openReadStream(ref: ArtifactRef): Promise<AsyncIterable<Uint8Array>>;

  headObject(ref: ArtifactRef): Promise<{ sizeBytes: number } | null>;

  /** Moves an object to the quarantine prefix (failed verification). */
  quarantine(ref: ArtifactRef, reason: string): Promise<ArtifactRef>;
}

export interface JobQueue<TPayload> {
  send(payload: TPayload, idempotencyKey: string): Promise<void>;
  receive(maxMessages: number, waitSeconds: number): Promise<QueueMessage<TPayload>[]>;
  delete(receiptHandle: string): Promise<void>;
  /** Puts an in-flight message back to invisible for delayMs (retry backoff). */
  changeVisibility?(receiptHandle: string, delayMs: number): Promise<void>;
}

export interface QueueMessage<TPayload> {
  receiptHandle: string;
  payload: TPayload;
  approximateReceiveCount: number;
}

export interface SecretStore {
  putDatabaseCredentials(secretName: string, password: string): Promise<string>;
  getDatabaseCredentials(secretArn: string): Promise<string>;
  deleteSecret(secretArn: string): Promise<void>;
}

export interface KeyManager {
  /** Returns the ARN of the organisation's data key, creating it on first use. */
  ensureOrgDataKey(organisationId: string): Promise<string>;
  /** Schedules an organisation's data key for deletion (org teardown flow). */
  scheduleOrgDataKeyDeletion(organisationId: string): Promise<void>;
}

export { classifyAwsError } from './errors.js';
export type { FailureKind } from './errors.js';
export { S3ArtifactStore } from './artifact-store/s3.js';
export type { AwsClientConfig } from './artifact-store/s3.js';
export { FakeArtifactStore } from './artifact-store/fake.js';
export { SqsJobQueue } from './job-queue/sqs.js';
export { FakeJobQueue } from './job-queue/fake.js';
export { SecretsManagerSecretStore } from './secret-store/secrets-manager.js';
export { FakeSecretStore } from './secret-store/fake.js';
export { KmsKeyManager } from './key-manager/kms.js';
export { FakeKeyManager } from './key-manager/fake.js';
