/**
 * Shutdown behaviour for the worker processes.
 *
 * On SIGTERM the loops stop receiving new messages, but the job already in
 * hand is awaited to completion: killing a backup halfway leaves a half-written
 * multipart upload and a job row that only the stale sweep can recover. That
 * wait has to be bounded, because a wedged job would otherwise hold the task
 * open until the orchestrator kills it, which is a harder stop than anything
 * the process can do for itself.
 *
 * The guard is deliberately dumb: one timer, one log line, one exit. Tests can
 * drive it directly without signals.
 */
export interface DrainGuardOptions {
  /** How long the in-flight job may take before the process gives up. */
  timeoutMs: number;
  /** Called once when the deadline passes. */
  onExpire: () => void;
  log: (event: string, fields: Record<string, unknown>) => void;
}

/** Starts the deadline. Returns a cancel function; calling it twice is safe. */
export function startDrainGuard(options: DrainGuardOptions): () => void {
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    options.log('worker_drain_timeout', { timeoutMs: options.timeoutMs });
    options.onExpire();
  }, options.timeoutMs);
  timer.unref?.();
  return () => {
    if (fired) return;
    clearTimeout(timer);
  };
}
