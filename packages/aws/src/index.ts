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
    /**
     * SSE-KMS encryption context (aws:s3:...), recorded on the object. Per
     * ADR 0006 the organisation id travels here so a KMS grant scoped to one
     * organisation's context cannot decrypt another's objects.
     */
    encryptionContext?: Record<string, string>;
  }): Promise<CompletedUpload>;

  /** Streams an object back out for verification (full re-read). */
  openReadStream(ref: ArtifactRef): Promise<AsyncIterable<Uint8Array>>;

  headObject(ref: ArtifactRef): Promise<{ sizeBytes: number } | null>;

  /** Moves an object to the quarantine prefix (failed verification). */
  quarantine(ref: ArtifactRef, reason: string): Promise<ArtifactRef>;

  /**
   * Deletes an object permanently, for retention. On a versioned bucket this
   * deletes the given version, because deleting without one only adds a delete
   * marker and leaves the bytes (and the bill) in place.
   */
  delete(ref: ArtifactRef): Promise<void>;
}

/**
 * What a queue says about itself. The worker emits these as metrics, because
 * the two questions that matter in an incident are how much work is waiting and
 * how long the oldest piece of it has been waiting, and neither is answerable
 * from inside the process.
 */
export interface QueueAttributes {
  visibleMessages?: number;
  inFlightMessages?: number;
  oldestMessageAgeSeconds?: number;
}

export interface JobQueue<TPayload> {
  /**
   * traceparent is the W3C trace context of the request that caused this work.
   * It travels as a message attribute, so the consumer logs its lines under the
   * same trace as the API request that queued them.
   */
  send(payload: TPayload, idempotencyKey: string, traceparent?: string): Promise<void>;
  receive(maxMessages: number, waitSeconds: number): Promise<QueueMessage<TPayload>[]>;
  delete(receiptHandle: string): Promise<void>;
  /** Puts an in-flight message back to invisible for delayMs (retry backoff). */
  changeVisibility?(receiptHandle: string, delayMs: number): Promise<void>;
  /** Queue depth and age, where the queue can report them. */
  getAttributes?(): Promise<QueueAttributes>;
}

export interface QueueMessage<TPayload> {
  receiptHandle: string;
  payload: TPayload;
  approximateReceiveCount: number;
  /** Trace context the producer attached, when it had one. */
  traceparent?: string;
}

export interface SecretStore {
  putDatabaseCredentials(secretName: string, password: string): Promise<string>;
  getDatabaseCredentials(secretArn: string): Promise<string>;
  deleteSecret(secretArn: string): Promise<void>;
}

export interface KeyManager {
  /**
   * Ensures the organisation has a KMS grant on the platform CMK scoped to
   * its encryption context (ADR 0006), and returns the CMK ARN to upload
   * with. Idempotent: repeated calls for one organisation reuse the grant.
   */
  ensureOrgDataKey(organisationId: string): Promise<string>;
  /** Revokes the organisation's grants (crypto-shredding on org teardown). */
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
export { buildArtifactKey, QUARANTINE_PREFIX } from './artifact-store/keys.js';
