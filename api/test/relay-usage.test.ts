import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordDailyUsage, summarize, USAGE_DAYS, yesterdayOf, type UsagePorts } from '../src/relay/usage.js';
import { freshTable, startDynamoLocal } from './dynamo-local.js';

let local: Awaited<ReturnType<typeof startDynamoLocal>>;
let db: DynamoDBDocumentClient;
let ports: UsagePorts;
let metrics: Record<string, number>;

beforeAll(async () => {
  local = await startDynamoLocal();
}, 120_000);
afterAll(() => local?.stop());

beforeEach(async () => {
  const fresh = await freshTable(local.endpoint);
  db = fresh.db;
  metrics = {};
  ports = {
    db,
    table: fresh.table,
    now: () => new Date('2026-11-24T15:30:00.000Z'), // 00:30 on the 25th in Japan
    limits: async () => ({ free: 100, plus: 200 }),
    metric: (name, value) => {
      metrics[name] = value;
    },
  };
});

const put = (Item: Record<string, unknown>) => db.send(new PutCommand({ TableName: ports.table, Item }));

describe('summarize', () => {
  it('gives the nearest-rank median and 90th percentile', () => {
    expect(summarize('2026-11-24', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 100)).toEqual({
      day: '2026-11-24',
      installs: 10,
      calls: 55,
      median: 5,
      p90: 9,
      max: 10,
      limit: 100,
      atLimit: 0,
    });
  });

  it('counts installs at the limit and leaves out counts given back to 0', () => {
    expect(summarize('d', [0, 100, 30, 100], 100)).toMatchObject({ installs: 3, calls: 230, median: 100, max: 100, atLimit: 2 });
  });

  it('is all zeros on a day nobody called', () => {
    expect(summarize('d', [], 100)).toEqual({ day: 'd', installs: 0, calls: 0, median: 0, p90: 0, max: 0, limit: 100, atLimit: 0 });
  });
});

describe('recordDailyUsage', () => {
  it('summarizes yesterday in Japan from the per-install counts only', async () => {
    expect(yesterdayOf(ports.now())).toBe('2026-11-24');
    await put({ PK: 'QUOTA#a', SK: 'DAY#2026-11-24', count: 6 });
    await put({ PK: 'QUOTA#b', SK: 'DAY#2026-11-24', count: 29 });
    await put({ PK: 'QUOTA#c', SK: 'DAY#2026-11-24', count: 100 });
    await put({ PK: 'QUOTA#a', SK: 'DAY#2026-11-23', count: 50 }); // another day
    await put({ PK: 'SESSIONS#a', SK: 'DAY#2026-11-24', count: 3 }); // not calls

    const usage = await recordDailyUsage(ports);
    expect(usage).toEqual({ day: '2026-11-24', installs: 3, calls: 135, median: 29, p90: 100, max: 100, limit: 100, atLimit: 1 });

    const kept = (await db.send(new GetCommand({ TableName: ports.table, Key: { PK: 'USAGE', SK: 'DAY#2026-11-24' } }))).Item!;
    expect(kept).toMatchObject(usage);
    expect(Object.keys(kept).some((k) => k.includes('QUOTA'))).toBe(false);
    expect(kept.ttl).toBe(Date.UTC(2026, 10, 24) / 1000 + USAGE_DAYS * 24 * 3600);
    expect(metrics).toEqual({ UsageInstalls: 3, UsageCalls: 135, UsageMedian: 29, UsageP90: 100, UsageMax: 100, UsageAtLimit: 1, UsagePlusSubscriptions: 0, UsagePlusCalls: 0 });
  });

  it('keeps たっぷりプラン’s subscriptions apart from free installs', async () => {
    await put({ PK: 'QUOTA#a', SK: 'DAY#2026-11-24', count: 10 });
    await put({ PK: 'QUOTA#P-x', SK: 'DAY#2026-11-24', count: 120 });
    await put({ PK: 'QUOTA#P-y', SK: 'DAY#2026-11-24', count: 200 });
    const usage = await recordDailyUsage(ports);
    expect(usage).toMatchObject({ installs: 1, calls: 10, limit: 100 });
    expect(usage.plus).toEqual({ installs: 2, calls: 320, median: 120, p90: 200, max: 200, limit: 200, atLimit: 1 });
    expect(metrics).toMatchObject({ UsagePlusSubscriptions: 2, UsagePlusCalls: 320 });
  });

  it('redoes a given day', async () => {
    await put({ PK: 'QUOTA#a', SK: 'DAY#2026-11-20', count: 4 });
    expect(await recordDailyUsage(ports, '2026-11-20')).toMatchObject({ day: '2026-11-20', installs: 1, calls: 4 });
  });
});
