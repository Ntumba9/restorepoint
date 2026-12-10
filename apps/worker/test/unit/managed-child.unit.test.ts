/**
 * Process lifecycle for the children the worker starts.
 *
 * The point of these checks is the failure mode they rule out: a backup worker
 * that stops leaves `pg_dump` behind, and nothing in the platform knows it
 * exists. Each test starts a real process, stops it the way the worker does,
 * and looks at what is left in the process table afterwards.
 */
import { strict as assert } from 'node:assert';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ManagedChild,
  ManagedChildTimeout,
  createTempDir,
  managedChildCount,
  stopAllManagedChildren,
} from '../../src/process/managed-child';

const scripts: ReturnType<typeof createTempDir>[] = [];

/** Writes an executable shell script and returns its path. */
function script(body: string): string {
  const dir = createTempDir('rp-managed-child-');
  scripts.push(dir);
  const path = join(dir.path, 'child.sh');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

process.on('exit', () => {
  for (const dir of scripts) dir.dispose();
});

/** True when the pid exists and is not a zombie. */
function isAlive(pid: number): boolean {
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return false;
  const state = readFileSync(stat, 'utf8').split(') ')[1]?.split(' ')[0];
  return state !== 'Z';
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

test('a child that finishes on its own is reaped and nothing is signalled', async () => {
  const child = new ManagedChild({
    command: script('exit 0'),
    args: [],
    killGraceMs: 1_000,
  });
  const exit = await child.wait();
  assert.equal(exit.code, 0);
  assert.equal(exit.signal, null);
  assert.equal(child.hasExited, true);
  assert.equal(managedChildCount(), 0, 'a reaped child is not left registered');
});

test('graceful stop asks with SIGTERM and the child exits on its own', async () => {
  const dir = createTempDir('rp-managed-signal-');
  scripts.push(dir);
  const marker = join(dir.path, 'term-received');
  const ready = join(dir.path, 'trap-installed');
  const child = new ManagedChild({
    command: script(
      `trap 'touch ${marker}; exit 0' TERM\ntouch ${ready}\nwhile true; do sleep 0.05; done`,
    ),
    args: [],
    killGraceMs: 2_000,
  });
  assert.ok(child.pid !== undefined);
  const pid = child.pid;
  assert.ok(await waitUntil(() => existsSync(ready)), 'the child installed the SIGTERM trap');
  assert.ok(isAlive(pid), 'the child is running before the stop');
  const exit = await child.stop();
  assert.equal(exit.code, 0, 'the child handled SIGTERM and exited cleanly');
  assert.equal(exit.signal, null);
  assert.ok(existsSync(marker), 'the child saw SIGTERM rather than SIGKILL');
  assert.equal(isAlive(pid), false, 'the child is gone and reaped');
});

test('a child that ignores SIGTERM is killed once the grace period ends', async () => {
  const dir = createTempDir('rp-managed-ignore-');
  scripts.push(dir);
  const ready = join(dir.path, 'trap-installed');
  const child = new ManagedChild({
    // The trap has to be installed before the signal is sent, or the shell dies
    // on the default disposition and the test proves nothing about escalation.
    command: script(`trap '' TERM\ntouch ${ready}\nwhile true; do sleep 0.05; done`),
    args: [],
    killGraceMs: 200,
  });
  const pid = child.pid;
  assert.ok(pid !== undefined);
  assert.ok(await waitUntil(() => existsSync(ready)), 'the child installed the SIGTERM trap');
  const started = Date.now();
  const exit = await child.stop();
  const elapsed = Date.now() - started;
  assert.equal(exit.signal, 'SIGKILL', 'escalation reached SIGKILL');
  assert.ok(elapsed >= 180, `waited for the grace period before escalating (${elapsed}ms)`);
  assert.ok(elapsed < 2_000, `escalated promptly (${elapsed}ms)`);
  assert.equal(isAlive(pid), false);
});

test('stopping a child stops what the child started', async () => {
  const dir = createTempDir('rp-managed-group-');
  scripts.push(dir);
  const marker = join(dir.path, 'grandchild');
  // The shell starts a long-lived grandchild in the same process group and
  // waits for it. Signalling only the shell would leave that grandchild running.
  const child = new ManagedChild({
    command: script(`sleep 30 &\necho $! > ${marker}\nwait`),
    args: [],
    killGraceMs: 500,
  });
  assert.ok(await waitUntil(() => existsSync(marker)), 'the grandchild started');
  const grandchild = Number(readFileSync(marker, 'utf8').trim());
  assert.ok(isAlive(grandchild), 'the grandchild is running');
  await child.stop();
  assert.ok(
    await waitUntil(() => !isAlive(grandchild)),
    'the grandchild died with the process group',
  );
});

test('a child that overruns its deadline is stopped and the wait reports it', async () => {
  const child = new ManagedChild({
    command: script('sleep 30'),
    args: [],
    killGraceMs: 200,
  });
  const pid = child.pid;
  assert.ok(pid !== undefined);
  await assert.rejects(child.withTimeout(150), ManagedChildTimeout);
  assert.equal(isAlive(pid), false, 'the overrunning child is gone');
});

test('stop is idempotent and concurrent stops share one attempt', async () => {
  const child = new ManagedChild({
    command: script('sleep 30'),
    args: [],
    killGraceMs: 200,
  });
  const [first, second] = await Promise.all([child.stop(), child.stop()]);
  assert.deepEqual(first, second);
  const third = await child.stop();
  assert.deepEqual(third, first);
});

test('a shutdown stops every child this process started', async () => {
  const first = new ManagedChild({ command: script('sleep 30'), args: [], killGraceMs: 500 });
  const second = new ManagedChild({ command: script('sleep 30'), args: [], killGraceMs: 500 });
  const pids = [first.pid, second.pid].filter((pid): pid is number => pid !== undefined);
  assert.equal(pids.length, 2);
  assert.equal(managedChildCount(), 2);
  await stopAllManagedChildren(500);
  assert.equal(managedChildCount(), 0);
  assert.deepEqual(pids.map(isAlive), [false, false]);
});

test('a temporary directory is removed when it is disposed', () => {
  const dir = createTempDir('rp-temp-dir-');
  writeFileSync(join(dir.path, 'file'), 'x');
  assert.ok(existsSync(dir.path));
  dir.dispose();
  dir.dispose();
  assert.equal(existsSync(dir.path), false, 'dispose is idempotent and removes the tree');
});
