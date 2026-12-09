import type { KeyManager } from '../index.js';

/**
 * In-memory KeyManager mirroring the ADR 0006 grant model: one shared
 * platform key ARN, one recorded grant per organisation with its encryption
 * context constraint. Exposes grants for tests.
 */
export class FakeKeyManager implements KeyManager {
  private readonly grants = new Map<string, { grantId: string; organisationId: string }>();
  private counter = 0;

  constructor(private readonly platformKeyArn = 'fake:kms:platform-key') {}

  async ensureOrgDataKey(organisationId: string): Promise<string> {
    if (!this.grants.has(organisationId)) {
      this.counter += 1;
      this.grants.set(organisationId, {
        grantId: `fake-grant-${this.counter}`,
        organisationId,
      });
    }
    return this.platformKeyArn;
  }

  async scheduleOrgDataKeyDeletion(organisationId: string): Promise<void> {
    this.grants.delete(organisationId);
  }

  /** Test introspection: which organisations hold grants. */
  grantedOrganisations(): string[] {
    return [...this.grants.keys()];
  }
}
