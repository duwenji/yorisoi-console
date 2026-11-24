import { PutCommand, ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { dayOf } from './relay.js';

/** How long a day's summary is kept: a year and a month, to compare a season with last year's. */
export const USAGE_DAYS = 400;

/** Per-install counts of one day, as no install can be told apart (platform API-AI-RELAY R-13). */
export interface DailyUsage {
  day: string;
  /** Free installs; たっぷりプラン's subscriptions are in `plus` (API-AI-RELAY R-13). */
  /** Installs that called the operator's AI that day. */
  installs: number;
  calls: number;
  median: number;
  p90: number;
  max: number;
  /** The day's limit when the summary was made, and the installs that reached it. */
  limit: number;
  atLimit: number;
  /** The same per subscription on たっぷりプラン (R-16), without its own `plus`. */
  plus?: Omit<DailyUsage, 'day' | 'plus'>;
}

export interface UsagePorts {
  db: DynamoDBDocumentClient;
  table: string;
  now: () => Date;
  /** The free plan's and たっぷりプラン's daily limits. */
  limits: () => Promise<{ free: number; plus: number }>;
  metric: (name: string, value: number) => void;
}

/** The nearest-rank percentile of sorted counts. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export function summarize(day: string, counts: number[], limit: number): Omit<DailyUsage, 'plus'> {
  const sorted = counts.filter((c) => c > 0).sort((a, b) => a - b);
  return {
    day,
    installs: sorted.length,
    calls: sorted.reduce((a, b) => a + b, 0),
    median: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted.at(-1) ?? 0,
    limit,
    atLimit: sorted.filter((c) => c >= limit).length,
  };
}

/** Yesterday in Japan, the day whose counts are complete at 00:30 JST. */
export function yesterdayOf(now: Date): string {
  return dayOf(new Date(now.getTime() - 24 * 3600 * 1000));
}

/**
 * Reads one day's per-install counts (kept 7 days) and keeps their summary only, with no install
 * in it, for USAGE_DAYS; the same numbers go to CloudWatch (platform value-proposition H-9).
 */
export async function recordDailyUsage(ports: UsagePorts, day = yesterdayOf(ports.now())): Promise<DailyUsage> {
  const counts: number[] = [];
  const plusCounts: number[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const out = await ports.db.send(
      new ScanCommand({
        TableName: ports.table,
        FilterExpression: 'begins_with(PK, :q) AND SK = :d',
        ExpressionAttributeValues: { ':q': 'QUOTA#', ':d': `DAY#${day}` },
        ProjectionExpression: 'PK, #n',
        ExpressionAttributeNames: { '#n': 'count' },
        ExclusiveStartKey: start,
      }),
    );
    for (const item of out.Items ?? []) (String(item.PK).startsWith('QUOTA#P-') ? plusCounts : counts).push(Number(item.count ?? 0));
    start = out.LastEvaluatedKey;
  } while (start);

  const limits = await ports.limits();
  const { day: _, ...plus } = summarize(day, plusCounts, limits.plus);
  const usage: DailyUsage = { ...summarize(day, counts, limits.free), ...(plus.installs > 0 ? { plus } : {}) };
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const ttl = Math.floor(Date.UTC(y, m - 1, d) / 1000) + USAGE_DAYS * 24 * 3600;
  await ports.db.send(new PutCommand({ TableName: ports.table, Item: { PK: 'USAGE', SK: `DAY#${day}`, ...usage, ttl } }));
  ports.metric('UsageInstalls', usage.installs);
  ports.metric('UsageCalls', usage.calls);
  ports.metric('UsageMedian', usage.median);
  ports.metric('UsageP90', usage.p90);
  ports.metric('UsageMax', usage.max);
  ports.metric('UsageAtLimit', usage.atLimit);
  ports.metric('UsagePlusSubscriptions', plus.installs);
  ports.metric('UsagePlusCalls', plus.calls);
  console.log(JSON.stringify({ event: 'usage', ...usage }));
  return usage;
}
