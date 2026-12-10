/**
 * Retention selection: which artifacts a policy retires.
 *
 * The cases that matter are the ones that decide whether a customer keeps a
 * recovery point: the newest artifact is never retired, the daily/weekly/monthly
 * windows keep the newest of each bucket, and a policy that keeps nothing still
 * cannot empty the instance.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  retentionHorizonMs,
  selectArtifactsToExpire,
  type RetentionArtifact,
} from '../../src/retention/selection';

const artifact = (id: string, iso: string, size = 1): RetentionArtifact => ({
  id,
  uploadedAt: new Date(iso),
  sizeBytes: BigInt(size),
});

test('an empty instance has nothing to expire', () => {
  const decision = selectArtifactsToExpire([], { keepDaily: 7, keepWeekly: 4, keepMonthly: 6 });
  assert.deepEqual(decision.keep, []);
  assert.deepEqual(decision.expire, []);
});

test('the newest artifact is kept even when the policy keeps nothing', () => {
  const artifacts = [
    artifact('new', '2027-01-10T02:00:00.000Z'),
    artifact('old', '2027-01-09T02:00:00.000Z'),
  ];
  const decision = selectArtifactsToExpire(artifacts, {
    keepDaily: 0,
    keepWeekly: 0,
    keepMonthly: 0,
  });
  assert.deepEqual(
    decision.keep.map((item) => item.id),
    ['new'],
  );
  assert.deepEqual(
    decision.expire.map((item) => item.id),
    ['old'],
  );
});

test('keep-daily keeps the newest artifact of each of the last N days with backups', () => {
  const artifacts = [
    artifact('d1-early', '2027-01-10T01:00:00.000Z'),
    artifact('d1-late', '2027-01-10T03:00:00.000Z'),
    artifact('d2', '2027-01-09T02:00:00.000Z'),
    artifact('d3', '2027-01-08T02:00:00.000Z'),
    artifact('d4', '2027-01-07T02:00:00.000Z'),
  ];
  const decision = selectArtifactsToExpire(artifacts, {
    keepDaily: 2,
    keepWeekly: 0,
    keepMonthly: 0,
  });
  assert.deepEqual(decision.keep.map((item) => item.id).sort(), ['d1-late', 'd2'].sort());
  assert.deepEqual(decision.expire.map((item) => item.id).sort(), ['d1-early', 'd3', 'd4'].sort());
});

test('the weekly window keeps a month of dailies down to four', () => {
  // One artifact a day through January 2027, keeping 0 daily, 4 weekly.
  const artifacts = Array.from({ length: 31 }, (_, index) =>
    artifact(`d${index + 1}`, `2027-01-${String(index + 1).padStart(2, '0')}T02:00:00.000Z`),
  );
  const decision = selectArtifactsToExpire(artifacts, {
    keepDaily: 0,
    keepWeekly: 4,
    keepMonthly: 0,
  });
  assert.equal(decision.keep.length, 4, decision.keep.map((item) => item.id).join(','));
  // The newest four ISO weeks are the ones kept.
  assert.deepEqual(
    decision.keep.map((item) => item.id),
    ['d31', 'd24', 'd17', 'd10'],
  );
  assert.equal(decision.expire.length, 27);
});

test('the monthly window keeps the newest of each month', () => {
  const artifacts = [
    artifact('jan-late', '2027-01-28T02:00:00.000Z'),
    artifact('jan-early', '2027-01-02T02:00:00.000Z'),
    artifact('dec', '2026-12-15T02:00:00.000Z'),
    artifact('nov', '2026-11-15T02:00:00.000Z'),
  ];
  const decision = selectArtifactsToExpire(artifacts, {
    keepDaily: 0,
    keepWeekly: 0,
    keepMonthly: 2,
  });
  assert.deepEqual(
    decision.keep.map((item) => item.id),
    ['jan-late', 'dec'],
  );
  assert.deepEqual(
    decision.expire.map((item) => item.id),
    ['jan-early', 'nov'],
  );
});

test('buckets count distinct days, not calendar days with no backups', () => {
  // Two backups a year apart, keep 7 daily: both are the newest of their day.
  const artifacts = [
    artifact('now', '2027-01-10T02:00:00.000Z'),
    artifact('last-year', '2026-01-10T02:00:00.000Z'),
  ];
  const decision = selectArtifactsToExpire(artifacts, {
    keepDaily: 7,
    keepWeekly: 0,
    keepMonthly: 0,
  });
  assert.deepEqual(
    decision.keep.map((item) => item.id),
    ['now', 'last-year'],
  );
  assert.deepEqual(decision.expire, []);
});

test('the horizon is the longest window and never zero', () => {
  assert.equal(
    retentionHorizonMs({ keepDaily: 7, keepWeekly: 4, keepMonthly: 6 }),
    186 * 86_400_000,
  );
  assert.equal(retentionHorizonMs({ keepDaily: 0, keepWeekly: 0, keepMonthly: 0 }), 86_400_000);
  assert.equal(
    retentionHorizonMs({ keepDaily: 1, keepWeekly: 2, keepMonthly: 0 }),
    14 * 86_400_000,
  );
});
