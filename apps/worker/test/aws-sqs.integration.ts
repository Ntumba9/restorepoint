/**
 * The real SQS adapter, against real SQS.
 *
 * Nothing here runs by default: without a queue URL and credentials it prints
 * one SKIP line per check and exits 0, so a developer without AWS keeps a fast
 * suite. Set AWS_SQS_TEST_QUEUE_URL (and AWS_SQS_TEST_DLQ_URL for the redrive
 * check) to run it, and REQUIRE_AWS_SQS=1 to turn a skip into a failure so a CI
 * job that is supposed to cover AWS cannot pass by skipping.
 *
 * What it establishes, and nothing more: that this adapter's calls behave as the
 * platform assumes - a message survives a receive without being acknowledged, a
 * receipt handle is replaced by the next receive, the receive count grows,
 * ChangeMessageVisibility moves a message's next delivery, and a message that is
 * never acknowledged ends up in the dead-letter queue. It does not establish
 * throughput, ordering, or that any other part of the platform is correct.
 */
import { SqsJobQueue } from '@restorepoint/aws';

const QUEUE_URL = process.env.AWS_SQS_TEST_QUEUE_URL;
const DLQ_URL = process.env.AWS_SQS_TEST_DLQ_URL;
const REQUIRE = process.env.REQUIRE_AWS_SQS === '1';

let failures = 0;
let skips = 0;

const check = (name: string, ok: boolean, detail = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const skip = (name: string, reason: string): void => {
  console.log(`SKIP  ${name} - ${reason}`);
  skips += 1;
  if (REQUIRE) failures += 1;
};

const config = {
  region: process.env.AWS_REGION ?? 'eu-west-1',
  ...(process.env.AWS_ENDPOINT_URL ? { endpoint: process.env.AWS_ENDPOINT_URL } : {}),
};

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function main(): Promise<void> {
  if (!QUEUE_URL) {
    skip(
      'SQS adapter',
      'AWS_SQS_TEST_QUEUE_URL is not set; this suite never runs against a guessed queue',
    );
    console.log(
      failures === 0 ? `ALL CHECKS PASSED (${skips} skipped)` : `${failures} CHECK(S) FAILED`,
    );
    process.exit(failures === 0 ? 0 : 1);
  }

  const queue = new SqsJobQueue<{ backupJobId: string }>(QUEUE_URL, config);
  const idempotencyKey = `aws-sqs-itest-${Date.now()}`;
  const payload = { backupJobId: `itest-${Date.now()}` };

  await queue.send(payload, idempotencyKey);
  const [first] = await queue.receive(1, 10);
  check('a sent message is delivered', first?.payload.backupJobId === payload.backupJobId);
  check('the first delivery reports receive count 1', first?.approximateReceiveCount === 1);

  // Not acknowledged: the same message must come back, with a new handle.
  const redelivered = await waitFor(async () => (await queue.receive(1, 10))[0], 60_000);
  check('an unacknowledged message is redelivered', redelivered !== undefined);
  check(
    'redelivery replaces the receipt handle',
    redelivered !== undefined && redelivered.receiptHandle !== first?.receiptHandle,
  );
  check(
    'redelivery grows the receive count',
    redelivered !== undefined && redelivered.approximateReceiveCount >= 2,
    String(redelivered?.approximateReceiveCount),
  );

  // ChangeMessageVisibility pushes the next delivery out.
  if (redelivered !== undefined) {
    await queue.changeVisibility?.(redelivered.receiptHandle, 5_000);
    const immediately = await queue.receive(1, 0);
    check(
      'a message under a fresh visibility timeout is not delivered again',
      immediately.length === 0,
      `${immediately.length} delivered`,
    );
    const afterTimeout = await waitFor(async () => (await queue.receive(1, 10))[0], 20_000);
    check('the message returns once the timeout expires', afterTimeout !== undefined);
    if (afterTimeout !== undefined) {
      await queue.delete(afterTimeout.receiptHandle);
      const afterAck = await queue.receive(1, 0);
      check('an acknowledged message does not return', afterAck.length === 0);
    }
  }

  // Visibility extension, the way the worker's heartbeat does it: keep pushing
  // the deadline out while "the job is still running" and the message must not
  // come back. This exercises the call the heartbeat makes (changeVisibility on
  // the live receipt handle) for longer than the queue's visibility timeout; it
  // does not run the worker process itself.
  const held = await (async () => {
    const [message] = await queue.receive(1, 10);
    if (!message) return undefined;
    const until = Date.now() + 45_000;
    let extensions = 0;
    while (Date.now() < until) {
      await queue.changeVisibility?.(message.receiptHandle, 30_000);
      extensions += 1;
      const during = await queue.receive(1, 0);
      if (during.length > 0) {
        for (const extra of during) await queue.delete(extra.receiptHandle);
        return { extensions, redeliveredDuringExtension: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
    await queue.delete(message.receiptHandle);
    return { extensions, redeliveredDuringExtension: false };
  })();
  check(
    'a message whose visibility is extended is not redelivered while it is held',
    held !== undefined && held.extensions >= 5 && held.redeliveredDuringExtension === false,
    held === undefined ? 'no message available' : `${held.extensions} extensions`,
  );

  // Duplicate delivery: the same payload sent twice is two messages, because a
  // standard queue does not deduplicate. The platform relies on that being true
  // and absorbs the duplicate in the job state machine.
  const duplicateKey = `${idempotencyKey}-dup`;
  await queue.send(payload, duplicateKey);
  await queue.send(payload, duplicateKey);
  const duplicates: string[] = [];
  await waitFor(async () => {
    const messages = await queue.receive(10, 5);
    for (const message of messages) {
      duplicates.push(message.receiptHandle);
      await queue.delete(message.receiptHandle);
    }
    return duplicates.length >= 2 ? true : undefined;
  }, 20_000);
  check(
    'a standard queue delivers a duplicate send as two messages',
    duplicates.length >= 2,
    `${duplicates.length} received`,
  );

  if (!DLQ_URL) {
    skip('dead-letter redrive', 'AWS_SQS_TEST_DLQ_URL is not set');
  } else {
    // Requires the source queue to have a redrive policy with a small
    // maxReceiveCount; the check reads the dead-letter queue directly.
    const dlq = new SqsJobQueue<{ backupJobId: string }>(DLQ_URL, config);
    const poison = { backupJobId: `itest-poison-${Date.now()}` };
    await queue.send(poison, `aws-sqs-itest-poison-${Date.now()}`);
    const dead = await waitFor(async () => {
      const [message] = await dlq.receive(1, 5);
      if (message) await dlq.delete(message.receiptHandle);
      return message;
    }, 120_000);
    check('a message that is never acknowledged reaches the dead-letter queue', dead !== undefined);
  }

  const attributes = await queue.getAttributes?.();
  check('queue attributes are readable', typeof attributes?.visibleMessages === 'number');

  console.log(
    failures === 0
      ? `ALL CHECKS PASSED${skips > 0 ? ` (${skips} skipped)` : ''}`
      : `${failures} CHECK(S) FAILED`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main();
