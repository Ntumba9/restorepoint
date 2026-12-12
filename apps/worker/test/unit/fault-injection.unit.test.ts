/**
 * The failure injector itself: it has to fire where it says, exactly as often as
 * it says, and it has to be impossible to arm in production.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  FaultInjected,
  FaultInjectionRefused,
  createFaultInjector,
  tripAfterFirstChunk,
} from '../../src/faults';

test('an injector refuses to be created for production', () => {
  assert.throws(
    () => createFaultInjector([{ point: 'queue.ack' }], { nodeEnv: 'production' }),
    FaultInjectionRefused,
  );
  assert.doesNotThrow(() => createFaultInjector([], { nodeEnv: 'test' }));
});

test('a checkpoint that is not armed returns without failing', async () => {
  const faults = createFaultInjector([{ point: 'queue.ack' }], { nodeEnv: 'test' });
  await faults.trip('artifact.commit', { jobId: 'job-1' });
  assert.deepEqual(faults.fired(), []);
});

test('an armed checkpoint fails once and then stops firing', async () => {
  const faults = createFaultInjector([{ point: 'artifact.commit' }], { nodeEnv: 'test' });
  await assert.rejects(faults.trip('artifact.commit', { jobId: 'job-1' }), (error: unknown) => {
    assert.ok(error instanceof FaultInjected);
    assert.equal(error.point, 'artifact.commit');
    assert.deepEqual(error.context, { jobId: 'job-1' });
    return true;
  });
  await faults.trip('artifact.commit', { jobId: 'job-1' });
  assert.deepEqual(faults.fired(), ['artifact.commit']);
});

test('times makes a checkpoint fire a fixed number of times', async () => {
  const faults = createFaultInjector([{ point: 's3.upload', times: 2 }], { nodeEnv: 'test' });
  await assert.rejects(faults.trip('s3.upload'));
  await assert.rejects(faults.trip('s3.upload'));
  await faults.trip('s3.upload');
  assert.deepEqual(faults.fired(), ['s3.upload', 's3.upload']);
});

test('a stream checkpoint fires after the first chunk, not before it', async () => {
  const faults = createFaultInjector([{ point: 'dump.stream' }], { nodeEnv: 'test' });
  const delivered: number[] = [];
  const stream = tripAfterFirstChunk(
    (async function* () {
      yield new Uint8Array([1, 2, 3]);
      yield new Uint8Array([4, 5, 6]);
    })(),
    faults,
    'dump.stream',
  );
  await assert.rejects(async () => {
    for await (const chunk of stream) delivered.push(chunk.length);
  }, FaultInjected);
  assert.deepEqual(delivered, [3], 'the first chunk was handed on before the failure');
});
