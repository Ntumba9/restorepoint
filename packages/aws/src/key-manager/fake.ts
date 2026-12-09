import type { KeyManager } from '../index.js';

export class FakeKeyManager implements KeyManager {
  private readonly keys = new Map<string, string>();

  async ensureOrgDataKey(organisationId: string): Promise<string> {
    let arn = this.keys.get(organisationId);
    if (!arn) {
      arn = `fake:kms:key/${organisationId}`;
      this.keys.set(organisationId, arn);
    }
    return arn;
  }

  async scheduleOrgDataKeyDeletion(organisationId: string): Promise<void> {
    this.keys.delete(organisationId);
  }
}
