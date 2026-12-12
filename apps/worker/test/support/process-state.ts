/**
 * What the operating system thinks of a pid.
 *
 * A drill has to tell three cases apart, because they mean different things:
 * the process is gone; it is still running, which is an orphan that can keep
 * consuming CPU, memory or a database connection; or it has exited and nobody
 * has reaped it, which is a zombie entry with no resources behind it. Treating
 * "a pid exists" as "the process is alive" is how an orphan goes unnoticed.
 */
import { existsSync, readFileSync } from 'node:fs';

export type ProcessState = 'missing' | 'running' | 'defunct';

/**
 * Any state other than a zombie counts as running. Sleeping (`S`), uninterruptible
 * sleep (`D`, typically blocked in a read or a write) and stopped (`T`) are all
 * live processes that can hold a database connection or write into a pipe, so the
 * only state treated as not running is `Z`, plus `X` if the kernel ever reports it.
 */
const NOT_RUNNING = new Set(['Z', 'X']);

/**
 * Reads the pid's state and its start time. The start time is what makes the
 * answer about this process rather than whatever later inherited the pid: two
 * readings of the same pid with different start times are different processes.
 */
export function processIdentity(pid: number): { state: ProcessState; starttime?: string } {
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return { state: 'missing' };
  // The command name can contain spaces and parentheses, so the fields are read
  // after the closing parenthesis. After that the fields are positional, which
  // puts the state at index 0 and the start time (field 22) at index 19.
  const rest = readFileSync(stat, 'utf8').split(') ')[1];
  if (rest === undefined) return { state: 'missing' };
  const fields = rest.split(' ');
  const state = fields[0];
  if (state === undefined) return { state: 'missing' };
  return {
    state: NOT_RUNNING.has(state) ? 'defunct' : 'running',
    starttime: fields[19],
  };
}

export function processState(pid: number, expectedStarttime?: string): ProcessState {
  const identity = processIdentity(pid);
  if (identity.state === 'missing') return 'missing';
  if (
    expectedStarttime !== undefined &&
    identity.starttime !== undefined &&
    identity.starttime !== expectedStarttime
  ) {
    // The pid now belongs to a different process, so the one the drill started is
    // gone. Reporting it as running would be a false orphan; reporting it as
    // defunct would claim an exit that was never observed.
    return 'missing';
  }
  return identity.state;
}

/** Waits until the process is no longer running, and reports what it settled as. */
export async function waitUntilNotRunning(
  pid: number,
  timeoutMs = 5_000,
  expectedStarttime?: string,
): Promise<ProcessState> {
  const deadline = Date.now() + timeoutMs;
  let state = processState(pid, expectedStarttime);
  while (state === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    state = processState(pid, expectedStarttime);
  }
  return state;
}
