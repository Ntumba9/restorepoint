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

export function processState(pid: number): ProcessState {
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return 'missing';
  // The command name can contain spaces and parentheses, so the state field is
  // read after the closing parenthesis.
  const fields = readFileSync(stat, 'utf8').split(') ');
  const state = fields[1]?.split(' ')[0];
  if (state === undefined) return 'missing';
  return state === 'Z' ? 'defunct' : 'running';
}

/** Waits until the process is no longer running, and reports what it settled as. */
export async function waitUntilNotRunning(pid: number, timeoutMs = 5_000): Promise<ProcessState> {
  const deadline = Date.now() + timeoutMs;
  let state = processState(pid);
  while (state === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    state = processState(pid);
  }
  return state;
}
