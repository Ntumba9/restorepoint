/**
 * The observability primitives: the level that is actually enforced, the
 * redaction that keeps a credential out of a log line, the EMF document
 * CloudWatch reads, and the trace context that ties a request to the work it
 * caused.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MetricDimensionError,
  childTrace,
  createEmfDocument,
  createLogger,
  currentTrace,
  currentTraceparent,
  formatTraceparent,
  parseTraceparent,
  redactFields,
  runWithTrace,
  startTrace,
} from '../src/index';

function capture(options: Parameters<typeof createLogger>[0]) {
  const lines: string[] = [];
  const logger = createLogger({ ...options, sink: (line) => lines.push(line) });
  return { logger, lines, last: () => JSON.parse(lines[lines.length - 1]) };
}

test('the configured level is enforced, not decorative', () => {
  const { logger, lines } = capture({ service: 'worker', level: 'warn' });
  logger.debug('quiet_debug');
  logger.info('quiet_info');
  logger.warn('kept_warn');
  logger.error('kept_error');
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).event),
    ['kept_warn', 'kept_error'],
  );
});

test('a line carries time, level, service, event and the fields', () => {
  const { logger, last } = capture({
    service: 'worker',
    role: 'backup',
    now: () => new Date('2026-12-10T12:00:00.000Z'),
  });
  logger.info('backup_job_started', { jobId: 'job-1', attempt: 2 });
  const line = last();
  assert.equal(line.time, '2026-12-10T12:00:00.000Z');
  assert.equal(line.level, 'info');
  assert.equal(line.service, 'worker');
  assert.equal(line.role, 'backup');
  assert.equal(line.event, 'backup_job_started');
  assert.equal(line.jobId, 'job-1');
  assert.equal(line.attempt, 2);
});

test('a sensitive field is redacted by name, at any depth', () => {
  const { logger, last } = capture({ service: 'api' });
  logger.info('login_attempt', {
    email: 'someone@example.test',
    password: 'hunter2',
    headers: { authorization: 'Bearer abc', accept: 'application/json' },
    nested: { connectionString: 'postgres://user:secret@host/db' },
  });
  const line = last();
  assert.equal(line.email, 'someone@example.test');
  assert.equal(line.password, '[redacted]');
  assert.equal(line.headers.authorization, '[redacted]');
  assert.equal(line.headers.accept, 'application/json');
  assert.equal(line.nested.connectionString, '[redacted]');
  assert.equal(
    JSON.stringify(line).includes('hunter2'),
    false,
    'the password must not appear anywhere in the line',
  );
});

test('an Error becomes a name, message and stack rather than an empty object', () => {
  const { logger, last } = capture({ service: 'worker' });
  logger.error('backup_failed', { error: new Error('pg_dump exited 1') });
  const line = last();
  assert.equal(line.error.name, 'Error');
  assert.equal(line.error.message, 'pg_dump exited 1');
  assert.ok(typeof line.error.stack === 'string' && line.error.stack.length > 0);
});

test('a child logger keeps its bindings on every line', () => {
  const { logger, lines } = capture({ service: 'worker', base: { taskId: 'task-a' } });
  const job = logger.child({ traceId: 'a'.repeat(32), jobId: 'job-9' });
  job.info('step_one');
  job.warn('step_two');
  assert.deepEqual(
    lines.map((line) => {
      const parsed = JSON.parse(line);
      return [parsed.traceId, parsed.jobId, parsed.taskId];
    }),
    [
      ['a'.repeat(32), 'job-9', 'task-a'],
      ['a'.repeat(32), 'job-9', 'task-a'],
    ],
  );
});

test('pretty format is for a human and json is for a log sink', () => {
  const pretty = capture({ service: 'worker', format: 'pretty', now: () => new Date(0) });
  pretty.logger.info('worker_started', { role: 'backup' });
  assert.equal(
    pretty.lines[0],
    '1970-01-01T00:00:00.000Z INFO  worker_started service=worker role=backup',
  );
  const json = capture({ service: 'worker', format: 'json' });
  json.logger.info('worker_started', { role: 'backup' });
  assert.equal(JSON.parse(json.lines[0]).event, 'worker_started');
});

test('deep structures are truncated rather than logged whole', () => {
  const deep = { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } };
  const redacted = redactFields(deep);
  assert.equal(JSON.stringify(redacted).includes('[truncated]'), true);
});

test('a metric line is an EMF document CloudWatch can read', () => {
  const { logger, last } = capture({ service: 'worker', now: () => new Date(1_700_000_000_000) });
  logger.metric([{ name: 'BackupJobDuration', value: 4_200, unit: 'Milliseconds' }], {
    service: 'worker',
    role: 'backup',
  });
  const line = last();
  const declaration = line._aws.CloudWatchMetrics[0];
  assert.equal(line._aws.Timestamp, 1_700_000_000_000);
  assert.equal(declaration.Namespace, 'RestorePoint');
  assert.deepEqual(declaration.Dimensions, [['role', 'service']]);
  assert.deepEqual(declaration.Metrics, [{ Name: 'BackupJobDuration', Unit: 'Milliseconds' }]);
  assert.equal(line.BackupJobDuration, 4_200);
  assert.equal(line.role, 'backup');
});

test('a dimension outside the allowed list is refused', () => {
  assert.throws(
    () =>
      createEmfDocument({
        namespace: 'RestorePoint',
        metrics: [{ name: 'BackupsVerified', value: 1 }],
        // @ts-expect-error deliberately outside the closed list
        dimensions: { organisationId: 'org-1' },
      }),
    MetricDimensionError,
  );
});

test('a metric that is not a finite number is refused', () => {
  assert.throws(
    () =>
      createEmfDocument({
        namespace: 'RestorePoint',
        metrics: [{ name: 'QueueAge', value: Number.NaN }],
        dimensions: { queue: 'backup' },
      }),
    MetricDimensionError,
  );
});

test('a trace context round-trips through traceparent', () => {
  const context = { traceId: 'b'.repeat(32), spanId: 'c'.repeat(16), sampled: true };
  assert.equal(formatTraceparent(context), `00-${'b'.repeat(32)}-${'c'.repeat(16)}-01`);
  assert.deepEqual(parseTraceparent(formatTraceparent(context)), context);
});

test('a malformed traceparent is refused rather than guessed', () => {
  const zeroTrace = `00-${'0'.repeat(32)}-${'c'.repeat(16)}-01`;
  const zeroSpan = `00-${'b'.repeat(32)}-${'0'.repeat(16)}-01`;
  for (const header of [
    undefined,
    '',
    'not-a-traceparent',
    zeroTrace,
    zeroSpan,
    `ff-${'b'.repeat(32)}-${'c'.repeat(16)}-01`,
    `00-${'b'.repeat(31)}-${'c'.repeat(16)}-01`,
    `00-${'b'.repeat(32)}-${'c'.repeat(16)}`,
  ]) {
    assert.equal(parseTraceparent(header), null, `expected null for ${String(header)}`);
  }
});

test('a child keeps the trace id and takes a new span id', () => {
  const parent = startTrace();
  const child = childTrace(parent);
  assert.equal(child.traceId, parent.traceId);
  assert.notEqual(child.spanId, parent.spanId);
  assert.equal(child.sampled, parent.sampled);
  assert.match(parent.traceId, /^[0-9a-f]{32}$/);
  assert.match(parent.spanId, /^[0-9a-f]{16}$/);
});

test('a trace follows the asynchronous work started inside it', async () => {
  const trace = startTrace();
  const seen = await runWithTrace(trace, async () => {
    // Two awaits deep, the way a service reaches the outbox inside a
    // transaction: the context has to survive the whole chain.
    await new Promise((resolve) => setTimeout(resolve, 1));
    return { trace: currentTrace(), traceparent: currentTraceparent() };
  });
  assert.deepEqual(seen.trace, trace);
  assert.equal(seen.traceparent, formatTraceparent(trace));
});

test('concurrent requests do not see the other trace', async () => {
  const first = startTrace();
  const second = startTrace();
  const [a, b] = await Promise.all([
    runWithTrace(first, async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return currentTrace();
    }),
    runWithTrace(second, async () => currentTrace()),
  ]);
  assert.equal(a?.traceId, first.traceId);
  assert.equal(b?.traceId, second.traceId);
});

test('outside a request there is no trace to record, and none is invented', () => {
  assert.equal(currentTrace(), null);
  assert.equal(currentTraceparent(), null);
});
