import { AsyncLocalStorage } from 'node:async_hooks';
import type { TraceContext } from './trace';
import { formatTraceparent } from './trace';

/**
 * The trace of the work in progress, for the code that cannot be handed it.
 *
 * A request enters through an interceptor, but the outbox row that queues the
 * work is written several layers down inside a transaction. Threading a context
 * parameter through every function between them would touch every signature and
 * still be forgotten by the next one. AsyncLocalStorage follows the promise
 * chain instead, so a service asks what trace it is inside and gets the right
 * answer, including under concurrent requests.
 */
const storage = new AsyncLocalStorage<TraceContext>();

export function runWithTrace<T>(trace: TraceContext, fn: () => T): T {
  return storage.run(trace, fn);
}

export function currentTrace(): TraceContext | null {
  return storage.getStore() ?? null;
}

/** The header to store on an outbox row, or null outside a traced request. */
export function currentTraceparent(): string | null {
  const trace = currentTrace();
  return trace ? formatTraceparent(trace) : null;
}
