import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  type QueueAttributeName,
  MessageAttributeValue,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import type { JobQueue, QueueAttributes, QueueMessage } from '../index.js';
import type { AwsClientConfig } from '../artifact-store/s3.js';

/**
 * SQS JobQueue. Payloads are JSON. The queue is a standard queue (at-least-
 * once): the idempotency key travels as a message attribute for consumers and
 * operators, but SQS itself does not deduplicate. Exactly-once delivery is not
 * claimed anywhere: the outbox publishes before it stamps, so a crash can
 * duplicate a message, and every consumer claims the job with a conditional
 * status transition so a duplicate cannot run the work twice. Long polling on
 * receive.
 */
export class SqsJobQueue<TPayload> implements JobQueue<TPayload> {
  private readonly client: SQSClient;

  constructor(
    private readonly queueUrl: string,
    config: AwsClientConfig,
  ) {
    this.client = new SQSClient({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    });
  }

  async send(payload: TPayload, idempotencyKey: string, traceparent?: string): Promise<void> {
    const attributes: Record<string, MessageAttributeValue> = {
      idempotency_key: { DataType: 'String', StringValue: idempotencyKey },
    };
    if (traceparent) {
      attributes.traceparent = { DataType: 'String', StringValue: traceparent };
    }
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(payload),
        MessageAttributes: attributes,
        ...(this.queueUrl.endsWith('.fifo')
          ? { MessageDeduplicationId: idempotencyKey, MessageGroupId: 'restorepoint' }
          : {}),
      }),
    );
  }

  async receive(maxMessages: number, waitSeconds: number): Promise<QueueMessage<TPayload>[]> {
    const response = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl,
        MaxNumberOfMessages: Math.min(maxMessages, 10),
        WaitTimeSeconds: waitSeconds,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        MessageAttributeNames: ['traceparent'],
      }),
    );
    return (response.Messages ?? []).map((message) => {
      const traceparent = message.MessageAttributes?.traceparent?.StringValue;
      return {
        receiptHandle: message.ReceiptHandle ?? '',
        payload: JSON.parse(message.Body ?? 'null') as TPayload,
        approximateReceiveCount: Number(message.Attributes?.ApproximateReceiveCount ?? '1'),
        ...(traceparent ? { traceparent } : {}),
      };
    });
  }

  async getAttributes(): Promise<QueueAttributes> {
    const response = await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: this.queueUrl,
        AttributeNames: [
          'ApproximateNumberOfMessages',
          'ApproximateNumberOfMessagesNotVisible',
          'ApproximateAgeOfOldestMessage',
        ] as QueueAttributeName[],
      }),
    );
    const attributes: Record<string, string | undefined> = response.Attributes ?? {};
    const number = (name: string): number | undefined => {
      const value = attributes[name];
      return value === undefined ? undefined : Number(value);
    };
    const visible = number('ApproximateNumberOfMessages');
    const inFlight = number('ApproximateNumberOfMessagesNotVisible');
    const age = number('ApproximateAgeOfOldestMessage');
    return {
      ...(visible === undefined ? {} : { visibleMessages: visible }),
      ...(inFlight === undefined ? {} : { inFlightMessages: inFlight }),
      ...(age === undefined ? {} : { oldestMessageAgeSeconds: age }),
    };
  }

  async changeVisibility(receiptHandle: string, delayMs: number): Promise<void> {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: Math.max(0, Math.min(43_200, Math.round(delayMs / 1000))),
      }),
    );
  }

  async delete(receiptHandle: string): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receiptHandle }),
    );
  }
}
