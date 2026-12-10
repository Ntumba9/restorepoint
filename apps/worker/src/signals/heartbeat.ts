import type { JobQueue } from '@restorepoint/aws';
import type { Logger } from '@restorepoint/observability';

/**
 * What a live worker says about itself.
 *
 * Three signals, because they answer three different questions:
 *
 * - the heartbeat answers "is this process alive and looping". A worker that
 *   dies, wedges or loses its database connection stops emitting, and that is
 *   the only signal that catches a silent stop. Every log line is silent when
 *   nothing is happening, which is why the absence of a heartbeat is the alarm
 *   and not the absence of errors.
 * - queue depth answers "is work piling up faster than it is consumed".
 * - the age of the oldest message answers "is the queue stuck". Depth alone
 *   cannot tell a busy queue from a wedged one: a hundred messages that are all
 *   moving is healthy, one message nobody can claim is an outage.
 *
 * These go out as CloudWatch EMF lines from inside the log stream, so no agent
 * has to scrape anything and the numbers live beside the log lines that explain
 * them. The alarms live in Terraform, on the conditions that mean something:
 * heartbeat missing, age over threshold, dead-letter depth above zero.
 */
export interface HeartbeatQueue {
  /** Short, fixed label. It becomes a metric dimension, so it must not vary. */
  name: string;
  queue: JobQueue<unknown>;
}

export interface HeartbeatDeps {
  log: Logger;
  role: string;
  queues: HeartbeatQueue[];
  /** Reported as a field, not a dimension: leadership moves between tasks. */
  leading?: () => boolean;
  now?: () => Date;
}

/**
 * One heartbeat: the fact that this worker is alive, plus what its queues look
 * like. Never throws: a queue that cannot be read must not take the heartbeat
 * down with it, because a heartbeat that stops when something else is wrong is
 * a false alarm on the wrong thing.
 */
export async function emitHeartbeat(deps: HeartbeatDeps): Promise<void> {
  deps.log.metric(
    [{ name: 'WorkerHeartbeat', value: 1, unit: 'Count' }],
    { service: 'worker', role: deps.role },
    { leading: deps.leading?.() ?? false, time: (deps.now?.() ?? new Date()).toISOString() },
  );

  for (const { name, queue } of deps.queues) {
    if (!queue.getAttributes) continue;
    let attributes;
    try {
      attributes = await queue.getAttributes();
    } catch (error) {
      deps.log.warn('queue_attributes_failed', { queue: name, error: String(error) });
      continue;
    }
    if (attributes.visibleMessages !== undefined) {
      deps.log.metric(
        [{ name: 'WorkerQueueVisibleMessages', value: attributes.visibleMessages, unit: 'Count' }],
        { service: 'worker', role: deps.role, queue: name },
      );
    }
    if (attributes.inFlightMessages !== undefined) {
      deps.log.metric(
        [
          {
            name: 'WorkerQueueInFlightMessages',
            value: attributes.inFlightMessages,
            unit: 'Count',
          },
        ],
        { service: 'worker', role: deps.role, queue: name },
      );
    }
    if (attributes.oldestMessageAgeSeconds !== undefined) {
      deps.log.metric(
        [
          {
            name: 'WorkerQueueOldestMessageAgeSeconds',
            value: attributes.oldestMessageAgeSeconds,
            unit: 'Seconds',
          },
        ],
        { service: 'worker', role: deps.role, queue: name },
      );
    }
  }
}

/** Runs the heartbeat on an interval. Returns a stop function. */
export function startHeartbeat(
  deps: HeartbeatDeps & { intervalMs: number },
  isStopping: () => boolean,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped || isStopping()) return;
    await emitHeartbeat(deps);
    if (stopped || isStopping()) return;
    timer = setTimeout(() => void tick(), deps.intervalMs);
    timer.unref?.();
  };
  void tick();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
