import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { EventBridgeEvent } from 'aws-lambda';
import { recordFeedback, type FeedbackPorts, type SesFeedback } from './feedback.js';

const ports: FeedbackPorts = {
  db: DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }),
  table: process.env.TABLE_NAME || (() => { throw new Error('TABLE_NAME is not set'); })(),
  now: () => new Date(),
};

/** SES's bounce and complaint events for the publishers' mail (DES-006 J-13); EventBridge retries a failure. */
export async function handler(event: EventBridgeEvent<string, SesFeedback>): Promise<void> {
  const outcome = await recordFeedback(ports, event.detail);
  console.log(JSON.stringify({ messageId: event.detail.mail.messageId, eventType: event.detail.eventType, outcome }));
}
