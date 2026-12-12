/**
 * What the drills are allowed to conclude from a pid.
 *
 * The distinction that matters: a dump blocked in a read or a write is still
 * alive and can hold a database connection, so only a zombie counts as not
 * running. These checks use real processes rather than a fabricated /proc entry,
 * because the state letters are the kernel's, not ours.
 */
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { processIdentity, processState, waitUntilNotRunning } from '../support/process-state';

test('a sleeping process counts as running, not as gone', async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    assert.ok(child.pid !== undefined);
    // A freshly started sleep is normally in S (interruptible sleep) within
    // milliseconds, which is exactly the state an orphaned dump sits in while it
    // waits on a pipe. It must not be read as "not running".
    const state = processState(child.pid);
    assert.equal(state, 'running');
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
    await new Promise((resolve) => child.on('exit', resolve));
  }
});

test('a pid that now belongs to another process is not this process', async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    assert.ok(child.pid !== undefined);
    const identity = processIdentity(child.pid);
    assert.ok(identity.starttime !== undefined, 'the start time is readable');
    // A different start time is what pid reuse looks like: the number is the
    // same and the process behind it is not, so the drill must not call it a
    // running orphan.
    const mismatched = `${Number(identity.starttime) + 1}`;
    assert.equal(processState(child.pid, mismatched), 'missing');
    assert.equal(processState(child.pid, identity.starttime), 'running');
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
    await new Promise((resolve) => child.on('exit', resolve));
  }
});

test('a pid that has exited and been reaped is missing, not running', async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  assert.ok(child.pid !== undefined);
  const pid = child.pid;
  child.kill('SIGKILL');
  await new Promise((resolve) => child.on('exit', resolve));
  // The test process is the parent, so node reaps it: the pid is gone entirely.
  const state = await waitUntilNotRunning(pid, 2_000);
  assert.equal(state, 'missing');
});

// The defunct case is not fabricated here: the abrupt-kill drills observe a real
// unreaped dump and record the state they saw.
