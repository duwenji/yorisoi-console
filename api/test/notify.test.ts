import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Notice } from '../src/console/deps.js';
import { recordFeedback } from '../src/notify/feedback.js';
import { deliver, render, type Mail, type NotifyPorts } from '../src/notify/notify.js';
import { freshTable, startDynamoLocal } from './dynamo-local.js';

const PUB = '01JZ0000000000000000000000';
const CONSOLE = 'https://console.example';

let local: Awaited<ReturnType<typeof startDynamoLocal>>;
let ports: NotifyPorts;
let sent: Mail[];
let failSend: boolean;

beforeAll(async () => {
  local = await startDynamoLocal();
}, 120_000);
afterAll(() => local?.stop());

beforeEach(async () => {
  const fresh = await freshTable(local.endpoint);
  sent = [];
  failSend = false;
  ports = {
    db: fresh.db,
    table: fresh.table,
    now: () => new Date('2026-10-04T03:00:00.000Z'),
    consoleUrl: CONSOLE,
    emailOf: async (sub) => (sub === 'sub-alice' ? 'alice@example.com' : undefined),
    send: async (mail) => {
      if (failSend) throw Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' });
      sent.push(mail);
      return `msg-${sent.length}`;
    },
  };
  await fresh.db.send(new PutCommand({ TableName: fresh.table, Item: { PK: `PUB#${PUB}`, SK: 'PUB', publisherId: PUB, ownerSub: 'sub-alice', status: 'active' } }));
});

const notice = (over: Partial<Notice> = {}): Notice => ({
  noticeId: '01JZ0000000000000000000001', event: 'submission.returned', publisherId: PUB, channelId: 'kamakura-history', version: 2,
  findings: [{ item: '2.2', detail: '立入禁止の場所に誘っている' }], message: '直してください', ...over,
});

async function audit() {
  const out = await ports.db.send(new QueryCommand({ TableName: ports.table, IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :t', ExpressionAttributeValues: { ':t': `TARGET#PUB#${PUB}` } }));
  return (out.Items ?? []).map((i) => ({ action: i.action, actorRole: i.actorRole, detail: i.detail }));
}

describe('the publisher’s emails', () => {
  it('says what happened, why, and where to look, for every event', () => {
    const mail = render(notice(), CONSOLE);
    expect(mail.subject).toBe('【SanpoGuide】チャンネル kamakura-history の版 2 を差し戻しました');
    expect(mail.body).toContain('・2.2: 立入禁止の場所に誘っている');
    expect(mail.body).toContain('直してください');
    expect(mail.body).toContain(`${CONSOLE}/channels/kamakura-history`);
    for (const event of ['submission.approved', 'submission.rejected', 'channel.revoked', 'transfer.approved', 'transfer.rejected'] as const) {
      expect(render(notice({ event }), CONSOLE).subject).toMatch(/^【SanpoGuide】.+/);
    }
    for (const event of ['studio.reported', 'studio.renamed', 'studio.rename_declined'] as const) {
      const studio = render(notice({ event, channelId: undefined, version: undefined, findings: undefined, message: undefined, studioId: 'S1' }), CONSOLE);
      expect(studio.subject).toMatch(/^【SanpoGuide】.*スタジオ/);
      expect(studio.body).toContain(`${CONSOLE}/studio`);
    }
    expect(render(notice({ event: 'transfer.approved', channelId: undefined, returned: 2 }), CONSOLE).body).toContain('2 件を差し戻しました');
  });

  it('sends once to the verified address and records it without the address', async () => {
    expect(await deliver(ports, notice(), 1, 3)).toBe('sent');
    expect(await deliver(ports, notice(), 1, 3)).toBe('duplicate');
    expect(sent.map((m) => m.to)).toEqual(['alice@example.com']);
    expect(sent[0]!.tags).toEqual({ publisher: PUB, notice: notice().noticeId, event: 'submission.returned' });
    const log = await audit();
    expect(log).toEqual([{ action: 'notification.sent', actorRole: 'system', detail: { event: 'submission.returned', noticeId: notice().noticeId, messageId: 'msg-1' } }]);
    expect(JSON.stringify(log)).not.toContain('alice@example.com');
  });

  it('retries a failed send and records the failure on the last attempt', async () => {
    failSend = true;
    await expect(deliver(ports, notice(), 1, 3)).rejects.toThrow('throttled');
    expect(await audit()).toEqual([]);
    await expect(deliver(ports, notice(), 3, 3)).rejects.toThrow('throttled');
    expect(await audit()).toEqual([
      { action: 'notification.failed', actorRole: 'system', detail: { event: 'submission.returned', noticeId: notice().noticeId, error: 'TooManyRequestsException', attempts: 3 } },
    ]);
  });

  it('skips a publisher with no verified address, or one that has left', async () => {
    await ports.db.send(new PutCommand({ TableName: ports.table, Item: { PK: `PUB#${PUB}`, SK: 'PUB', publisherId: PUB, ownerSub: 'sub-alice', status: 'deleted' } }));
    expect(await deliver(ports, notice(), 1, 3)).toBe('skipped');
    expect(sent).toEqual([]);
    expect((await audit())[0]).toMatchObject({ action: 'notification.failed', detail: { error: 'no_verified_email' } });
  });
});

describe('bounces and complaints (DES-006 J-13)', () => {
  const tags = { 'ses:configuration-set': ['notify'], publisher: [PUB], notice: ['01JZ0000000000000000000001'], event: ['submission.returned'] };

  it('records a bounce and a complaint once each against the publisher, without the address', async () => {
    const bounce = {
      eventType: 'Bounce',
      mail: { messageId: 'msg-1', tags },
      bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'alice@example.com' }] },
    };
    expect(await recordFeedback(ports, bounce)).toBe('recorded');
    expect(await recordFeedback(ports, bounce)).toBe('duplicate');
    expect(await recordFeedback(ports, { eventType: 'Complaint', mail: { messageId: 'msg-1', tags }, complaint: { complaintFeedbackType: 'abuse', complainedRecipients: [{ emailAddress: 'alice@example.com' }] } })).toBe('recorded');
    // Both can be written in the same millisecond, so the order isn't fixed.
    const log = (await audit()).sort((a, b) => String(a.action).localeCompare(String(b.action)));
    expect(log).toEqual([
      { action: 'notification.bounced', actorRole: 'system', detail: { messageId: 'msg-1', event: 'submission.returned', noticeId: '01JZ0000000000000000000001', bounceType: 'Permanent', bounceSubType: 'General', recipients: 1 } },
      { action: 'notification.complained', actorRole: 'system', detail: { messageId: 'msg-1', event: 'submission.returned', noticeId: '01JZ0000000000000000000001', feedbackType: 'abuse', recipients: 1 } },
    ]);
    expect(JSON.stringify(log)).not.toContain('alice@example.com');
  });

  it('leaves other events', async () => {
    expect(await recordFeedback(ports, { eventType: 'Delivery', mail: { messageId: 'msg-2', tags } })).toBe('ignored');
    expect(await audit()).toEqual([]);
  });
});
