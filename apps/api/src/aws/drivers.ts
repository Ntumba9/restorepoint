import { loadEnv } from '@restorepoint/config';
import {
  FakeArtifactStore,
  FakeJobQueue,
  FakeSecretStore,
  S3ArtifactStore,
  SecretsManagerSecretStore,
  SqsJobQueue,
  type ArtifactStore,
  type JobQueue,
  type SecretStore,
} from '@restorepoint/aws';

export interface AwsDrivers {
  artifactStore: ArtifactStore;
  backupQueue: JobQueue<unknown>;
  secretStore: SecretStore;
}

/**
 * Same wiring as the worker, kept independently so the API can run with the
 * fake drivers in dev while the worker runs against LocalStack, or the
 * reverse.
 */
export function buildAwsDrivers(): AwsDrivers {
  const env = loadEnv(process.env);
  if (env.AWS_DRIVER === 'fake') {
    return {
      artifactStore: new FakeArtifactStore(env.BACKUP_BUCKET_NAME),
      backupQueue: new FakeJobQueue<unknown>(),
      secretStore: new FakeSecretStore(),
    };
  }
  const clientConfig = { region: env.AWS_REGION, endpoint: env.AWS_ENDPOINT_URL };
  if (!env.SQS_BACKUP_QUEUE_URL) {
    throw new Error('SQS_BACKUP_QUEUE_URL is required when AWS_DRIVER=aws');
  }
  return {
    artifactStore: new S3ArtifactStore(env.BACKUP_BUCKET_NAME, clientConfig),
    backupQueue: new SqsJobQueue<unknown>(env.SQS_BACKUP_QUEUE_URL, clientConfig),
    secretStore: new SecretsManagerSecretStore(clientConfig),
  };
}
