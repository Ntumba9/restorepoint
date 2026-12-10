import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyFailure, retryBackoffMs } from '../../src/backup/failures.js';

/**
 * Unit tests for the backup retry policy (apps/worker/src/backup/failures.ts).
 * The integration suites prove the policy end to end against a real database;
 * these pin the classification and backoff arithmetic without one, including
 * the cases a live test cannot reach on demand (throttling, version mismatch).
 */

function errorWith(properties: Record<string, unknown>, message = 'failure'): Error {
  return Object.assign(new Error(message), properties);
}

describe('classifyFailure', () => {
  it('treats network-level source failures as retryable', () => {
    const result = classifyFailure(errorWith({ code: 'ECONNREFUSED' }, 'connect ECONNREFUSED'));
    assert.equal(result.category, 'SOURCE_UNREACHABLE');
    assert.equal(result.retryable, true);
  });

  it('treats a rejected password as permanent', () => {
    const result = classifyFailure(
      errorWith({ code: '28P01' }, 'password authentication failed for user "restorepoint"'),
    );
    assert.equal(result.category, 'SOURCE_AUTH_FAILED');
    assert.equal(result.retryable, false);
  });

  it('treats a missing database or role as permanent', () => {
    assert.equal(classifyFailure(errorWith({ code: '3D000' })).retryable, false);
    assert.equal(classifyFailure(errorWith({ code: '28000' })).retryable, false);
  });

  it('treats a pg_dump major version mismatch as permanent', () => {
    const result = classifyFailure(
      errorWith({ name: 'PgDumpVersionMismatch' }, 'pg_dump 15 cannot dump a 16 server'),
    );
    assert.equal(result.category, 'PG_DUMP_VERSION_MISMATCH');
    assert.equal(result.retryable, false);
  });

  it('classifies AWS access denial as a permanent upload failure', () => {
    const result = classifyFailure(
      errorWith({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }, 'denied'),
    );
    assert.equal(result.category, 'UPLOAD_ERROR');
    assert.equal(result.retryable, false);
  });

  it('classifies AWS throttling as a retryable upload failure', () => {
    const result = classifyFailure(
      errorWith({ name: 'ThrottlingException', $metadata: { httpStatusCode: 429 } }, 'slow down'),
    );
    assert.equal(result.category, 'UPLOAD_ERROR');
    assert.equal(result.retryable, true);
  });

  it('defaults an unclassified failure to retryable, never silently permanent', () => {
    const result = classifyFailure(new Error('boom'));
    assert.equal(result.category, 'COMMIT_ERROR');
    assert.equal(result.retryable, true);
  });

  it('caps the recorded detail at 500 characters', () => {
    const result = classifyFailure(new Error('x'.repeat(2000)));
    assert.equal(result.detail.length, 500);
  });
});

describe('retryBackoffMs', () => {
  const base = 30_000;

  it('doubles per attempt', () => {
    assert.equal(
      retryBackoffMs(base, 1, () => 0),
      30_000,
    );
    assert.equal(
      retryBackoffMs(base, 2, () => 0),
      60_000,
    );
    assert.equal(
      retryBackoffMs(base, 3, () => 0),
      120_000,
    );
  });

  it('treats attempt 0 and negative attempts as the first attempt', () => {
    assert.equal(
      retryBackoffMs(base, 0, () => 0),
      30_000,
    );
    assert.equal(
      retryBackoffMs(base, -3, () => 0),
      30_000,
    );
  });

  it('caps the exponential part at 15 minutes', () => {
    assert.equal(
      retryBackoffMs(base, 20, () => 0),
      900_000,
    );
  });

  it('adds sub-second jitter on top of the cap', () => {
    const withJitter = retryBackoffMs(base, 20, () => 0.999999);
    assert.ok(withJitter > 900_000, 'jitter must be positive');
    assert.ok(withJitter < 901_000, 'jitter must stay under one second');
  });
});
