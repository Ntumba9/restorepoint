/**
 * The heartbeat: what a live worker says about itself, and what it must keep
 * saying when something around it is broken.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { JobQueue, QueueAttributes } from '@restorepoint/aws';
import { createLogger } from '@restorepoint/observability';
import { emitHeartbeat, startHeartbeat } from '../../src/signals/heartbeat.js';

function capture() {
  const lines: string[] = [];
  const log = createLogger({
    service: 'worker',
    level: 'debug',
    sink: (line) => lines.push(line),
  });
  return {
    log,
    lines,
    metrics: () => lines.map((line) => JSON.parse(line)).filter((line) => line.event === 'metric'),
    events: () => lines.map((line) => JSON.parse(line)).map((line) => line.event),
  };
}

function queueWith(
  attributes: QueueAttributes | (() => Promise<QueueAttributes>),
): JobQueue<unknown> {
  return {
    send: async () => undefined,
    receive: async () => [],
    delete: async () => undefined,
    getAttributes: typeof attributes === 'function' ? attributes : async () => attributes,
  };
}

test('the heartbeat carries the role and the leader flag as a field', async () => {
  const { log, metrics } = capture();
  await emitHeartbeat({
    log,
    role: 'backup',
    queues: [],
    leading: () => true,
    now: () => new Date('2026-12-10T12:00:00.000Z'),
  });
  const [heartbeat] = metrics();
  assert.equal(heartbeat.WorkerHeartbeat, 1);
  assert.deepEqual(heartbeat._aws.CloudWatchMetrics[0].Dimensions, [['role', 'service']]);
  assert.equal(heartbeat.role, 'backup');
  assert.equal(heartbeat.service, 'worker');
  assert.equal(heartbeat.leading, true);
});

test('queue depth, in-flight count and the age of the oldest message are reported', async () => {
  const { log, metrics } = capture();
  await emitHeartbeat({
    log,
    role: 'restore',
    queues: [
      {
        name: 'restore',
        queue: queueWith({ visibleMessages: 4, inFlightMessages: 1, oldestMessageAgeSeconds: 90 }),
      },
    ],
  });
  const byName = Object.fromEntries(
    metrics().map((line) => [line._aws.CloudWatchMetrics[0].Metrics[0].Name, line]),
  );
  assert.equal(byName.WorkerQueueVisibleMessages.WorkerQueueVisibleMessages, 4);
  assert.equal(byName.WorkerQueueInFlightMessages.WorkerQueueInFlightMessages, 1);
  assert.equal(byName.WorkerQueueOldestMessageAgeSeconds.WorkerQueueOldestMessageAgeSeconds, 90);
  assert.deepEqual(byName.WorkerQueueOldestMessageAgeSeconds._aws.CloudWatchMetrics[0].Dimensions, [
    ['queue', 'role', 'service'],
  ]);
  assert.equal(byName.WorkerQueueOldestMessageAgeSeconds.queue, 'restore');
});

test('a queue that cannot be read is logged and does not take the heartbeat down', async () => {
  const { log, metrics, events } = capture();
  await emitHeartbeat({
    log,
    role: 'backup',
    queues: [
      {
        name: 'backup',
        queue: queueWith(async () => {
          throw new Error('AccessDenied');
        }),
      },
    ],
  });
  assert.equal(events().includes('queue_attributes_failed'), true);
  assert.equal(
    metrics().some((line) => line.WorkerHeartbeat === 1),
    true,
    'the heartbeat must still be emitted when a queue read fails',
  );
});

test('a queue that reports nothing produces no metric rather than a zero', async () => {
  const { log, metrics } = capture();
  await emitHeartbeat({
    log,
    role: 'backup',
    queues: [{ name: 'backup', queue: queueWith({}) }],
  });
  assert.deepEqual(
    metrics().map((line) => line._aws.CloudWatchMetrics[0].Metrics[0].Name),
    ['WorkerHeartbeat'],
  );
});

test('the loop stops when asked, and does not fire after shutdown', async () => {
  const { log, lines } = capture();
  let stopping = false;
  const stop = startHeartbeat({ log, role: 'backup', queues: [], intervalMs: 5 }, () => stopping);
  await new Promise((resolve) => setTimeout(resolve, 30));
  stopping = true;
  stop();
  const afterStop = lines.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(lines.length, afterStop, 'no heartbeat after the stop');
  assert.ok(afterStop > 0, 'at least one heartbeat before the stop');
});
