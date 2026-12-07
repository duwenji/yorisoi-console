import { TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { auditItem } from '../console/deps.js';

/**
 * Bounces and complaints about the publishers' mail (DES-006 J-13). SES sends them through the notifier's
 * configuration set to EventBridge; each is recorded once in the audit log against the publisher and the notice
 * the mail's tags name, without the address.
 */

export interface FeedbackPorts {
  db: DynamoDBDocumentClient;
  table: string;
  now: () => Date;
}

/** The part of SES's EventBridge event (`detail`) that is read. */
export interface SesFeedback {
  eventType: string;
  mail: { messageId: string; tags?: Record<string, string[]> };
  bounce?: { bounceType?: string; bounceSubType?: string; bouncedRecipients?: unknown[] };
  complaint?: { complaintFeedbackType?: string; complaintSubType?: string | null; complainedRecipients?: unknown[] };
}

const SYSTEM = { sub: 'notifier', roles: [] };
/** How long a recorded feedback is remembered, to drop one EventBridge delivers twice. */
const REMEMBER_DAYS = 30;

const tag = (f: SesFeedback, name: string): string | undefined => f.mail.tags?.[name]?.[0];

export async function recordFeedback(ports: FeedbackPorts, f: SesFeedback): Promise<'recorded' | 'duplicate' | 'ignored'> {
  const kind = f.eventType === 'Bounce' ? 'bounced' : f.eventType === 'Complaint' ? 'complained' : undefined;
  if (!kind) return 'ignored';
  const publisher = tag(f, 'publisher');
  const detail: Record<string, unknown> = { messageId: f.mail.messageId, event: tag(f, 'event'), noticeId: tag(f, 'notice') };
  if (kind === 'bounced') {
    Object.assign(detail, { bounceType: f.bounce?.bounceType, bounceSubType: f.bounce?.bounceSubType, recipients: f.bounce?.bouncedRecipients?.length });
  } else {
    Object.assign(detail, { feedbackType: f.complaint?.complaintFeedbackType ?? f.complaint?.complaintSubType ?? undefined, recipients: f.complaint?.complainedRecipients?.length });
  }
  const ttl = Math.floor(ports.now().getTime() / 1000) + REMEMBER_DAYS * 86_400;
  try {
    await ports.db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: ports.table,
              Item: { PK: `FEEDBACK#${f.mail.messageId}`, SK: kind, type: 'feedback', ttl },
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
          auditItem(ports, SYSTEM, { action: `notification.${kind}`, target: publisher ? `PUB#${publisher}` : 'MAIL#untagged', detail }),
        ],
      }),
    );
  } catch (e) {
    if (e instanceof Error && e.name === 'TransactionCanceledException' && String(e.message).includes('ConditionalCheckFailed')) return 'duplicate';
    throw e;
  }
  return 'recorded';
}
