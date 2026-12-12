/**
 * Child processes the worker starts and is responsible for ending.
 *
 * A backup worker spawns `pg_dump`, which is a process of its own with a
 * lifetime nobody else tracks. When the worker stops normally the dump has to
 * stop with it; when the worker stops abruptly nothing can run in the worker
 * any more, so the dump has to be built to die on its own. Both cases are
 * handled here rather than in each caller:
 *
 *   - every child gets its own process group, so a signal reaches the child and
 *     anything it started (a wrapper script's real dump, for instance);
 *   - `stop()` asks with SIGTERM, waits a bounded grace period, then insists
 *     with SIGKILL, and always awaits the exit so the child is reaped;
 *   - `stopAllManagedChildren()` is what a process-wide shutdown calls, so no
 *     child outlives the worker it belongs to;
 *   - children are spawned with their stdout/stderr as pipes, so a worker that
 *     is killed outright takes the reader away and the child's next write fails
 *     instead of leaving it running forever.
 *
 * Reaping matters even when the child is already dead: a child that exits while
 * its parent lives on is a zombie until the parent waits for it, and a worker
 * that leaks one per job eventually runs out of process table.
 */
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ManagedChildOptions {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Defaults to stdout and stderr piped, stdin ignored. */
  stdio?: StdioOptions;
  /** How long SIGTERM gets before SIGKILL. */
  killGraceMs: number;
  /** Called with the child's pid as soon as it is known, for logs and tests. */
  onSpawn?: (pid: number) => void;
}

export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export class ManagedChildTimeout extends Error {
  override name = 'ManagedChildTimeout';
  constructor(public readonly timeoutMs: number) {
    super(`child process did not finish within ${timeoutMs}ms`);
  }
}

/** Children still registered as alive in this process. */
const live = new Set<ManagedChild>();

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export class ManagedChild {
  private readonly child: ChildProcess;
  private readonly exited: Promise<ChildExit>;
  private readonly killGraceMs: number;
  private stopping: Promise<ChildExit> | null = null;
  private settled = false;

  constructor(options: ManagedChildOptions) {
    this.killGraceMs = options.killGraceMs;
    this.child = spawn(options.command, [...options.args], {
      env: options.env,
      stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
      // Its own process group: a signal to the group reaches the child and any
      // process it started, which a signal to the child alone would not.
      detached: true,
    });
    this.exited = new Promise<ChildExit>((resolve, reject) => {
      this.child.once('error', reject);
      this.child.once('close', (code, signal) => {
        this.settled = true;
        resolve({ code, signal });
      });
    });
    // The registry holds a child only while it is running; an unhandled
    // rejection here would take the worker down for a child that never started.
    this.exited
      .catch(() => undefined)
      .finally(() => {
        live.delete(this);
      });
    live.add(this);
    if (this.child.pid !== undefined) options.onSpawn?.(this.child.pid);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Null when the child was spawned without a pipe, or when the spawn failed. */
  get stdout(): NodeJS.ReadableStream | null {
    return this.child.stdout;
  }

  /** Null when the child was spawned without a pipe, or when the spawn failed. */
  get stderr(): NodeJS.ReadableStream | null {
    return this.child.stderr;
  }

  /** Whether the process has exited and been reaped. */
  get hasExited(): boolean {
    return this.settled;
  }

  /**
   * Sends a signal to the child's process group, falling back to the child
   * alone if the group is already gone. Returns false when there was no pid to
   * signal.
   */
  signal(signal: NodeJS.Signals): boolean {
    const pid = this.child.pid;
    if (pid === undefined) return false;
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      try {
        return this.child.kill(signal);
      } catch {
        return false;
      }
    }
  }

  /** Resolves when the child has exited and been reaped. */
  async wait(): Promise<ChildExit> {
    return await this.exited;
  }

  /**
   * Asks the child to stop (SIGTERM to its group), then kills it (SIGKILL)
   * after the grace period, and waits for the exit either way. Idempotent:
   * concurrent callers share one attempt.
   */
  async stop(): Promise<ChildExit> {
    if (this.stopping !== null) return await this.stopping;
    this.stopping = (async () => {
      if (this.settled) return await this.exited;
      this.signal('SIGTERM');
      const raced = await Promise.race([
        this.exited.then((exit) => ({ escalated: false as const, exit })),
        delay(this.killGraceMs).then(() => ({ escalated: true as const })),
      ]);
      if (!raced.escalated) return raced.exit;
      this.signal('SIGKILL');
      return await this.exited;
    })();
    return await this.stopping;
  }

  /**
   * Stops the child when the deadline passes, so a caller waiting on it cannot
   * wait forever. The timeout error is the caller's to classify.
   */
  async withTimeout(timeoutMs: number): Promise<ChildExit> {
    const raced = await Promise.race([
      this.exited.then((exit) => ({ timedOut: false as const, exit })),
      delay(timeoutMs).then(() => ({ timedOut: true as const })),
    ]);
    if (!raced.timedOut) return raced.exit;
    await this.stop();
    throw new ManagedChildTimeout(timeoutMs);
  }
}

/** Number of managed children still running in this process. */
export function managedChildCount(): number {
  return live.size;
}

/**
 * Ends every child this process started: SIGTERM to each group, one grace
 * period for all of them, then SIGKILL to whatever is left. Resolves once every
 * child has been reaped. This is what a shutdown calls when it cannot wait for
 * in-flight work any longer.
 */
export async function stopAllManagedChildren(graceMs: number): Promise<void> {
  const children = [...live];
  if (children.length === 0) return;
  for (const child of children) child.signal('SIGTERM');
  const deadline = Date.now() + graceMs;
  for (const child of children) {
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      const raced = await Promise.race([
        child.wait().then(() => true),
        delay(remaining).then(() => false),
      ]);
      if (raced) continue;
    }
    child.signal('SIGKILL');
  }
  await Promise.all(children.map((child) => child.wait().catch(() => undefined)));
}

/** A temporary directory whose removal is one call, for dumps and archives. */
export interface TempDir {
  path: string;
  dispose: () => void;
}

export function createTempDir(prefix: string): TempDir {
  const path = mkdtempSync(join(tmpdir(), prefix));
  let disposed = false;
  return {
    path,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      rmSync(path, { recursive: true, force: true });
    },
  };
}
