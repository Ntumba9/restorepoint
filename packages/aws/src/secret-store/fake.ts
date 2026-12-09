import { randomUUID } from 'node:crypto';
import type { SecretStore } from '../index.js';

/**
 * In-memory SecretStore. Values live only in this process, never on disk and
 * never in logs. Good enough for dev and tests; not for production, where the
 * Secrets Manager implementation is wired.
 */
export class FakeSecretStore implements SecretStore {
  private readonly secrets = new Map<string, string>();

  async putDatabaseCredentials(secretName: string, password: string): Promise<string> {
    const arn = `fake:secretsmanager:${secretName}#${randomUUID()}`;
    this.secrets.set(arn, password);
    return arn;
  }

  async getDatabaseCredentials(secretArn: string): Promise<string> {
    const value = this.secrets.get(secretArn);
    if (value === undefined) {
      const error = new Error(`secret not found: ${secretArn}`);
      error.name = 'NotFoundException';
      throw error;
    }
    return value;
  }

  async deleteSecret(secretArn: string): Promise<void> {
    this.secrets.delete(secretArn);
  }
}
