import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadEnv } from '../src/index.js';

/**
 * Unit tests for the environment contract. These run without a database or any
 * AWS access: the point is that a malformed environment fails at boot with a
 * message naming the variable, instead of surfacing later as a runtime
 * surprise (packages/config/src/index.ts).
 */
const MINIMAL = { JWT_SECRET: 'unit-test-fake-secret-0123456789abcdef' };

describe('loadEnv', () => {
  it('applies the documented defaults when only the required values are set', () => {
    const env = loadEnv({ ...MINIMAL });
    assert.equal(env.NODE_ENV, 'development');
    assert.equal(env.API_PORT, 3001);
    assert.equal(env.AWS_DRIVER, 'aws');
    assert.equal(env.VERIFICATION_MAX_ATTEMPTS, 3);
    assert.equal(env.PG_DUMP_BIN, 'pg_dump');
    assert.equal(env.RESTORE_TARGET_MAINTENANCE_DB, 'postgres');
  });

  it('coerces numeric strings and rejects non-positive numbers', () => {
    assert.equal(loadEnv({ ...MINIMAL, API_PORT: '4000' }).API_PORT, 4000);
    assert.throws(() => loadEnv({ ...MINIMAL, API_PORT: '0' }), /API_PORT/);
    assert.throws(() => loadEnv({ ...MINIMAL, WORKER_CONCURRENCY: 'many' }), /WORKER_CONCURRENCY/);
  });

  it('rejects a JWT_SECRET shorter than 32 characters', () => {
    assert.throws(() => loadEnv({ JWT_SECRET: 'too-short' }), /JWT_SECRET must be at least 32/);
    assert.throws(() => loadEnv({}), /JWT_SECRET/);
  });

  it('rejects values outside the declared enums', () => {
    assert.throws(() => loadEnv({ ...MINIMAL, NODE_ENV: 'staging' }), /NODE_ENV/);
    assert.throws(() => loadEnv({ ...MINIMAL, AWS_DRIVER: 'localstack' }), /AWS_DRIVER/);
    assert.throws(() => loadEnv({ ...MINIMAL, WORKER_ROLE: 'cleanup' }), /WORKER_ROLE/);
  });

  it('rejects malformed URLs', () => {
    assert.throws(() => loadEnv({ ...MINIMAL, WEB_BASE_URL: 'not-a-url' }), /WEB_BASE_URL/);
    assert.throws(
      () => loadEnv({ ...MINIMAL, AWS_ENDPOINT_URL: 'localhost:4566' }),
      /AWS_ENDPOINT_URL/,
    );
  });

  it('keeps AWS_ENDPOINT_URL when a LocalStack endpoint is configured', () => {
    const env = loadEnv({ ...MINIMAL, AWS_ENDPOINT_URL: 'http://localhost:4566' });
    assert.equal(env.AWS_ENDPOINT_URL, 'http://localhost:4566');
  });

  it('accepts a production environment that names the backup bucket and role', () => {
    const env = loadEnv({
      ...MINIMAL,
      NODE_ENV: 'production',
      BACKUP_BUCKET_NAME: 'restorepoint-backups-prod',
      WORKER_ROLE: 'backup',
    });
    assert.equal(env.NODE_ENV, 'production');
    assert.equal(env.WORKER_ROLE, 'backup');
    assert.equal(env.BACKUP_BUCKET_NAME, 'restorepoint-backups-prod');
  });
});
