/**
 * The recovery-point summary: the number that decides whether the platform
 * reports a customer's backups as current.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { summariseRecoveryPoints } from '../../src/signals/health.js';

const now = new Date('2026-12-10T12:00:00.000Z');

test('the oldest recovery point sets the reported age', () => {
  const summary = summariseRecoveryPoints(
    [
      { instanceId: 'a', newestUploadedAt: new Date('2026-12-10T11:00:00.000Z') },
      { instanceId: 'b', newestUploadedAt: new Date('2026-12-09T12:00:00.000Z') },
      { instanceId: 'c', newestUploadedAt: new Date('2026-12-10T09:00:00.000Z') },
    ],
    now,
  );
  assert.equal(summary.instances, 3);
  assert.equal(summary.maxAgeSeconds, 24 * 60 * 60);
  assert.equal(summary.oldestInstanceId, 'b');
  assert.equal(summary.instancesWithoutRecoveryPoint, 0);
});

test('an instance with no verified artifact is counted, not treated as zero age', () => {
  const summary = summariseRecoveryPoints(
    [
      { instanceId: 'a', newestUploadedAt: null },
      { instanceId: 'b', newestUploadedAt: new Date('2026-12-10T11:00:00.000Z') },
    ],
    now,
  );
  assert.equal(summary.instancesWithoutRecoveryPoint, 1);
  assert.equal(summary.maxAgeSeconds, 3600);
  assert.equal(summary.oldestInstanceId, 'b');
});

test('no instances at all reports zero rather than a failure', () => {
  const summary = summariseRecoveryPoints([], now);
  assert.deepEqual(summary, {
    instances: 0,
    instancesWithoutRecoveryPoint: 0,
    maxAgeSeconds: 0,
    oldestInstanceId: null,
  });
});

test('a clock that reports a future upload does not produce a negative age', () => {
  const summary = summariseRecoveryPoints(
    [{ instanceId: 'a', newestUploadedAt: new Date('2026-12-10T12:05:00.000Z') }],
    now,
  );
  assert.equal(summary.maxAgeSeconds, 0);
});
