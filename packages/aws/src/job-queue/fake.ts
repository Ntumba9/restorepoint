import { randomUUID } from 'node:crypto';
import type { JobQueue, QueueAttributes, QueueMessage } from '../index.js';

interface FakeMessage<TPayload> {
  receiptHandle: string;
  payload: TPayload;
  idempotencyKey: string;
  traceparent?: string;
  receiveCount: number;
  createdAt: number;
  visibleAt: number;
  deleted: boolean;
}

/**
 * In-memory queue with SQS-standard-queue semantics: at-least-once delivery,
 * visibility timeout, receive counts and idempotency-key dedup of in-flight
 * messages (SQS itself does not dedup standard queues - the outbox does - but
 * suppressing exact duplicates keeps the fake faithful for retry tests).
 */
export class FakeJobQueue<TPayload> implements JobQueue<TPayload> {
  private messages: FakeMessage<TPayload>[] = [];

  constructor(private readonly visibilityTimeoutMs = 30_000) {}

  async send(payload: TPayload, idempotencyKey: string, traceparent?: string): Promise<void> {
    const inFlight = this.messages.some((m) => !m.deleted && m.idempotencyKey === idempotencyKey);
    if (inFlight) return;
    this.messages.push({
      receiptHandle: randomUUID(),
      payload,
      idempotencyKey,
      ...(traceparent ? { traceparent } : {}),
      receiveCount: 0,
      createdAt: Date.now(),
      visibleAt: Date.now(),
      deleted: false,
    });
  }

  async receive(maxMessages: number, _waitSeconds: number): Promise<QueueMessage<TPayload>[]> {
    const now = Date.now();
    const visible = this.messages.filter((m) => !m.deleted && m.visibleAt <= now);
    const taken = visible.slice(0, maxMessages);
    for (const message of taken) {
      message.receiveCount += 1;
      message.receiptHandle = randomUUID();
      message.visibleAt = now + this.visibilityTimeoutMs;
    }
    return taken.map((m) => ({
      receiptHandle: m.receiptHandle,
      payload: m.payload,
      approximateReceiveCount: m.receiveCount,
      ...(m.traceparent ? { traceparent: m.traceparent } : {}),
    }));
  }

  async delete(receiptHandle: string): Promise<void> {
    const message = this.messages.find((m) => m.receiptHandle === receiptHandle && !m.deleted);
    if (message) message.deleted = true;
  }

  async getAttributes(): Promise<QueueAttributes> {
    const now = Date.now();
    const live = this.messages.filter((message) => !message.deleted);
    const visible = live.filter((message) => message.visibleAt <= now);
    const oldest = live.reduce<number | undefined>(
      (min, message) => (min === undefined || message.createdAt < min ? message.createdAt : min),
      undefined,
    );
    return {
      visibleMessages: visible.length,
      inFlightMessages: live.length - visible.length,
      ...(oldest === undefined
        ? {}
        : { oldestMessageAgeSeconds: Math.floor((now - oldest) / 1000) }),
    };
  }

  async changeVisibility(receiptHandle: string, delayMs: number): Promise<void> {
    const message = this.messages.find((m) => m.receiptHandle === receiptHandle && !m.deleted);
    if (message) message.visibleAt = Date.now() + delayMs;
  }

  /** Test introspection: messages not yet deleted. */
  pendingCount(): number {
    return this.messages.filter((m) => !m.deleted).length;
  }

  /** Test helper: force every in-flight message visible again (simulates a crash). */
  makeAllVisible(): void {
    for (const message of this.messages) {
      if (!message.deleted) message.visibleAt = Date.now();
    }
  }
}
