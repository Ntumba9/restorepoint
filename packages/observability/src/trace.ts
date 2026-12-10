/**
 * W3C trace context, without a tracing SDK.
 *
 * The platform has no collector to send spans to, so claiming distributed
 * tracing would be a claim nothing here can back. What it can do is carry the
 * identifier that makes one request's work findable across four systems: the
 * API that accepted it, the outbox row that queued it, the queue message that
 * delivered it and the worker that ran it. That identifier is the standard
 * `traceparent` header, so a collector added later reads it without a migration.
 */
import { randomBytes } from 'node:crypto';

export interface TraceContext {
  traceId: string;
  spanId: string;
  sampled: boolean;
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);

function randomHex(bytes: number): string {
  // Node's crypto, not Math.random: a trace id that collides makes two requests
  // look like one, which is the failure this whole mechanism exists to avoid.
  return randomBytes(bytes).toString('hex');
}

export function newTraceId(): string {
  return randomHex(16);
}

export function newSpanId(): string {
  return randomHex(8);
}

/** A fresh context for a request that arrived without one. */
export function startTrace(): TraceContext {
  return { traceId: newTraceId(), spanId: newSpanId(), sampled: true };
}

export function formatTraceparent(context: TraceContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? '01' : '00'}`;
}

/**
 * Parses a `traceparent` header. Anything malformed returns null rather than a
 * best guess: a made-up trace id is worse than none, because it silently joins
 * unrelated work.
 */
export function parseTraceparent(header: string | undefined | null): TraceContext | null {
  if (!header) return null;
  const match = TRACEPARENT.exec(header.trim().toLowerCase());
  if (!match) return null;
  // The groups are guaranteed by the pattern above; the empty fallbacks keep
  // the type checker and the linter honest without a non-null assertion.
  const version = match[1] ?? '';
  const traceId = match[2] ?? '';
  const spanId = match[3] ?? '';
  const flags = match[4] ?? '';
  if (version === 'ff') return null;
  if (traceId === ZERO_TRACE || spanId === ZERO_SPAN) return null;
  return { traceId, spanId, sampled: (parseInt(flags, 16) & 0x01) === 0x01 };
}

/**
 * The context a downstream step should use: the parent's trace id with a new
 * span, because a span id identifies one hop and reusing it makes two hops look
 * like one.
 */
export function childTrace(parent: TraceContext): TraceContext {
  return { traceId: parent.traceId, spanId: newSpanId(), sampled: parent.sampled };
}
