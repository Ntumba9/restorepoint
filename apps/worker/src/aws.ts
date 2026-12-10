import {
  FakeArtifactStore,
  FakeJobQueue,
  FakeKeyManager,
  FakeSecretStore,
  KmsKeyManager,
  S3ArtifactStore,
  SecretsManagerSecretStore,
  SqsJobQueue,
  type ArtifactStore,
  type JobQueue,
  type KeyManager,
  type SecretStore,
} from '@restorepoint/aws';
import type { Env } from '@restorepoint/config';

export interface BackupRequestedMessage {
  backupJobId: string;
}

export interface VerificationRequestedMessage {
  backupJobId: string;
}

export interface RestoreRequestedMessage {
  restoreJobId: string;
}

export interface AwsDrivers {
  artifactStore: ArtifactStore;
  backupQueue: JobQueue<BackupRequestedMessage>;
  verificationQueue: JobQueue<VerificationRequestedMessage>;
  restoreQueue: JobQueue<RestoreRequestedMessage>;
  secretStore: SecretStore;
  keyManager: KeyManager;
}

/**
 * Builds the AWS boundary implementations from configuration. 'fake' gives
 * in-memory drivers for dev and tests; 'aws' gives the real SDK clients,
 * pointed at LocalStack when AWS_ENDPOINT_URL is set.
 */
export function buildAwsDrivers(env: Env): AwsDrivers {
  if (env.AWS_DRIVER === 'fake') {
    return {
      artifactStore: new FakeArtifactStore(env.BACKUP_BUCKET_NAME),
      backupQueue: new FakeJobQueue<BackupRequestedMessage>(),
      verificationQueue: new FakeJobQueue<VerificationRequestedMessage>(),
      restoreQueue: new FakeJobQueue<RestoreRequestedMessage>(),
      secretStore: new FakeSecretStore(),
      keyManager: new FakeKeyManager(),
    };
  }
  const clientConfig = { region: env.AWS_REGION, endpoint: env.AWS_ENDPOINT_URL };
  if (!env.SQS_BACKUP_QUEUE_URL || !env.SQS_VERIFICATION_QUEUE_URL || !env.SQS_RESTORE_QUEUE_URL) {
    throw new Error(
      'SQS_BACKUP_QUEUE_URL, SQS_VERIFICATION_QUEUE_URL and SQS_RESTORE_QUEUE_URL are required when AWS_DRIVER=aws',
    );
  }
  const platformKeyArn = env.BACKUP_KMS_KEY_ARN;
  if (!platformKeyArn) {
    throw new Error(
      'BACKUP_KMS_KEY_ARN is required when AWS_DRIVER=aws (Terraform creates the platform CMK)',
    );
  }
  return {
    artifactStore: new S3ArtifactStore(env.BACKUP_BUCKET_NAME, clientConfig),
    backupQueue: new SqsJobQueue<BackupRequestedMessage>(env.SQS_BACKUP_QUEUE_URL, clientConfig),
    verificationQueue: new SqsJobQueue<VerificationRequestedMessage>(
      env.SQS_VERIFICATION_QUEUE_URL,
      clientConfig,
    ),
    restoreQueue: new SqsJobQueue<RestoreRequestedMessage>(env.SQS_RESTORE_QUEUE_URL, clientConfig),
    secretStore: new SecretsManagerSecretStore(clientConfig),
    keyManager: new KmsKeyManager(platformKeyArn, clientConfig),
  };
}
