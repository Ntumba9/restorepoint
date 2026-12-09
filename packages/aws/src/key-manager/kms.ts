import { CreateKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import type { KeyManager } from '../index.js';
import type { AwsClientConfig } from '../artifact-store/s3.js';

/**
 * KMS KeyManager: one symmetric data key per organisation, tagged so the
 * teardown flow can find and schedule it. Keys are used for SSE-KMS on
 * artifact uploads.
 */
export class KmsKeyManager implements KeyManager {
  private readonly client: KMSClient;

  constructor(config: AwsClientConfig) {
    this.client = new KMSClient({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
  }

  async ensureOrgDataKey(organisationId: string): Promise<string> {
    // KMS has no idempotent create; the alias lookup lives in the platform
    // database (organisations record the ARN on first backup). Phase 4 wires
    // the simple path: create on demand and return the ARN.
    const response = await this.client.send(
      new CreateKeyCommand({
        KeyUsage: 'ENCRYPT_DECRYPT',
        KeySpec: 'SYMMETRIC_DEFAULT',
        Tags: [{ TagKey: 'restorepoint:organisation', TagValue: organisationId }],
      }),
    );
    const arn = response.KeyMetadata?.Arn;
    if (!arn) throw new Error('KMS did not return a key ARN');
    return arn;
  }

  async scheduleOrgDataKeyDeletion(organisationId: string): Promise<void> {
    void organisationId;
    throw new Error('organisation key deletion is wired in the org teardown flow, not Phase 4');
  }
}
