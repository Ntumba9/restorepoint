/**
 * Deadline behaviour for a dump that will not finish.
 *
 * The failure path is the point: a backup job used to have no time limit, so a
 * wedged pg_dump held a worker and a half-written upload until the queue
 * redelivered the job. These checks start a stand-in binary that sleeps, stop
 * it, and assert the dump ends quickly with a permanent failure instead of
 * hanging.
 */
import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PgDumpAborted, streamPgDump, type PgDumpTarget } from '../../src/backup/pgdump';
import { classifyFailure } from '../../src/backup/failures';
import { startDrainGuard } from '../../src/lifecycle';

const target: PgDumpTarget = {
  host: 'db.example.test',
  port: 5432,
  username: 'backup',
  password: 'itest-fake-password',
  databaseName: 'app',
  sslMode: 'require',
};

function fakeBinary(body: string): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rp-fake-pgdump-'));
  const bin = join(dir, 'pg_dump');
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return { dir, bin };
}

test('an aborted dump stops promptly and says why', async () => {
  const { dir, bin } = fakeBinary('sleep 30');
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(
      async () => {
        for await (const chunk of streamPgDump(bin, target, { signal: controller.signal })) {
          void chunk;
        }
      },
      (error: unknown) => error instanceof PgDumpAborted,
    );
    assert.ok(Date.now() - started < 5_000, 'the dump must not wait for the child');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an already-aborted signal never lets the dump run to completion', async () => {
  const { dir, bin } = fakeBinary('sleep 30');
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(async () => {
      for await (const chunk of streamPgDump(bin, target, { signal: controller.signal })) {
        void chunk;
      }
    }, PgDumpAborted);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stopped dump is a permanent failure, not a retry', () => {
  const classified = classifyFailure(new PgDumpAborted('deadline reached'));
  assert.equal(classified.retryable, false);
  assert.equal(classified.category, 'DUMP_ERROR');
});

test('the drain guard fires once at its deadline', async () => {
  const events: string[] = [];
  let fired = 0;
  startDrainGuard({
    timeoutMs: 50,
    onExpire: () => {
      fired += 1;
    },
    log: (event) => events.push(event),
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(fired, 1);
  assert.deepEqual(events, ['worker_drain_timeout']);
});

test('cancelling the drain guard stops it firing', async () => {
  let fired = 0;
  const cancel = startDrainGuard({
    timeoutMs: 50,
    onExpire: () => {
      fired += 1;
    },
    log: () => undefined,
  });
  cancel();
  cancel();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(fired, 0);
});
