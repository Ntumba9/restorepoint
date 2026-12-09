import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import type { SecretStore } from '../index.js';
import type { AwsClientConfig } from '../artifact-store/s3.js';

/**
 * Secrets Manager SecretStore. Database passwords are written as plain string
 * secrets (one per database instance) and read into memory at backup time
 * only. They are never written to disk, logged, or stored in the platform
 * database - the instance row holds the ARN only.
 */
export class SecretsManagerSecretStore implements SecretStore {
  private readonly client: SecretsManagerClient;

  constructor(config: AwsClientConfig) {
    this.client = new SecretsManagerClient({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
  }

  async putDatabaseCredentials(secretName: string, password: string): Promise<string> {
    const response = await this.client.send(
      new CreateSecretCommand({ Name: secretName, SecretString: password }),
    );
    if (!response.ARN) throw new Error('Secrets Manager did not return an ARN');
    return response.ARN;
  }

  async getDatabaseCredentials(secretArn: string): Promise<string> {
    const response = await this.client.send(new GetSecretValueCommand({ SecretId: secretArn }));
    if (response.SecretString === undefined)
      throw new Error(`secret has no string value: ${secretArn}`);
    return response.SecretString;
  }

  async deleteSecret(secretArn: string): Promise<void> {
    await this.client.send(
      new DeleteSecretCommand({ SecretId: secretArn, ForceDeleteWithoutRecovery: true }),
    );
  }
}
