import {
  CreateGrantCommand,
  KMSClient,
  ListGrantsCommand,
  RetireGrantCommand,
} from '@aws-sdk/client-kms';
import type { KeyManager } from '../index.js';
import type { AwsClientConfig } from '../artifact-store/s3.js';

/**
 * KMS grant manager implementing ADR 0006: one platform CMK per environment,
 * one grant per organisation constrained by EncryptionContextSubset on
 * { organisation_id }. A grant scoped to org A's context cannot be used to
 * decrypt an object written with org B's context, which is what makes the
 * shared bucket safe. The worker task role gets its grant at deploy time;
 * this runtime path exists so a newly registered organisation works before
 * the next Terraform apply.
 *
 * NOTE: grant semantics are only meaningful against real AWS. LocalStack KMS
 * emulation does not enforce grant constraints, so the isolation property is
 * untested until the Phase 8 AWS run and is labelled accordingly.
 */
export class KmsKeyManager implements KeyManager {
  private readonly client: KMSClient;

  constructor(
    private readonly platformKeyArn: string,
    config: AwsClientConfig,
  ) {
    this.client = new KMSClient({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
  }

  async ensureOrgDataKey(organisationId: string): Promise<string> {
    const existing = await this.findOrgGrantId(organisationId);
    if (!existing) {
      await this.client.send(
        new CreateGrantCommand({
          KeyId: this.platformKeyArn,
          Name: `restorepoint-org-${organisationId}`,
          Operations: ['Encrypt', 'Decrypt', 'GenerateDataKey'],
          Constraints: {
            EncryptionContextSubset: { organisation_id: organisationId },
          },
        }),
      );
    }
    return this.platformKeyArn;
  }

  async scheduleOrgDataKeyDeletion(organisationId: string): Promise<void> {
    const grantId = await this.findOrgGrantId(organisationId);
    if (grantId) {
      await this.client.send(
        new RetireGrantCommand({ KeyId: this.platformKeyArn, GrantId: grantId }),
      );
    }
  }

  private async findOrgGrantId(organisationId: string): Promise<string | null> {
    const grants = await this.client.send(new ListGrantsCommand({ KeyId: this.platformKeyArn }));
    const match = (grants.Grants ?? []).find(
      (grant) => grant.Name === `restorepoint-org-${organisationId}`,
    );
    return match?.GrantId ?? null;
  }
}
