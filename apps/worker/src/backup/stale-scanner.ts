/**
 * The loop that re-drives jobs whose worker disappeared.
 *
 * This is the code the backup worker runs: `main.ts` starts it for the backup
 * role and stops it on SIGTERM. It lives here rather than inline in the worker
 * so a test can run the real loop, with the real interval and the real recovery
 * function, instead of calling `recoverStaleJobs` and calling that proof.
 *
 * Two properties matter and are why the loop is this small:
 *   - one pass failing (a database blip) must not end the loop, because the
 *     whole point of the loop is to keep working when something else broke;
 *   - passes must not overlap. A slow pass that is still running when the next
 *     tick arrives would scan the same jobs twice; the interval timer waits for
 *     the pass to finish before it sleeps again.
 */
import type { PrismaClient } from '@restorepoint/database';
import { recoverStaleJobs } from './recovery.js';

export interface StaleScannerOptions {
  prisma: PrismaClient;
  /** A job with no heartbeat for this long is treated as lost. */
  staleAfterMs: number;
  /** How long to wait between passes. */
  intervalMs: number;
  log: (event: string, fields: Record<string, unknown>) => void;
  /** Checked before each pass; the worker sets it on SIGTERM. */
  shouldStop?: () => boolean;
  /** Injected in tests so a pass can be driven without waiting. */
  sleep?: (ms: number) => Promise<void>;
}

export interface StaleScanner {
  /** Resolves when the loop has stopped. */
  done: Promise<void>;
  /** Asks the loop to stop after the current pass. */
  stop: () => void;
  /** Passes completed, for tests and logs. */
  passes: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * One pass: recover whatever is stale right now. Errors are logged and
 * swallowed so the caller's loop survives them.
 */
export async function runStaleScannerPass(
  options: Pick<StaleScannerOptions, 'prisma' | 'staleAfterMs' | 'log'>,
): Promise<number> {
  try {
    return await recoverStaleJobs(options.prisma, options.staleAfterMs, options.log);
  } catch (error) {
    options.log('stale_scan_error', { error: String(error) });
    return 0;
  }
}

/** Starts the loop. Call `stop()` and await `done` to end it. */
export function startStaleJobScanner(options: StaleScannerOptions): StaleScanner {
  const sleep = options.sleep ?? defaultSleep;
  // Held in an object because the loop reads it from a closure that a later
  // call mutates: a plain `let` narrows to its initial value here.
  const state = { stopped: false };
  let completed = 0;

  const done = (async () => {
    while (!state.stopped && options.shouldStop?.() !== true) {
      const recovered = await runStaleScannerPass(options);
      completed += 1;
      if (recovered > 0) {
        options.log('stale_jobs_recovered', { count: recovered, pass: completed });
      }
      if (state.stopped || options.shouldStop?.() === true) break;
      await sleep(options.intervalMs);
    }
  })();

  return {
    done,
    stop: () => {
      state.stopped = true;
    },
    passes: () => completed,
  };
}
