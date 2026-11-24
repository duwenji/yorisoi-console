import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { emitMetric, LIMIT_RANGE } from './aws.js';
import { recordDailyUsage, type DailyUsage } from './usage.js';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});

/** Run daily at 00:30 JST for yesterday; `{ "day": "yyyy-mm-dd" }` redoes a day still within 7 days. */
export async function handler(event: { day?: unknown } = {}): Promise<DailyUsage> {
  const day = typeof event.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(event.day) ? event.day : undefined;
  return recordDailyUsage(
    {
      db,
      table: process.env.TABLE_NAME!,
      now: () => new Date(),
      dailyLimit: async () => {
        const out = await ssm.send(new GetParameterCommand({ Name: process.env.PARAM_DAILY_LIMIT! }));
        const limit = Number(out.Parameter?.Value);
        return Number.isInteger(limit) && limit >= LIMIT_RANGE.min && limit <= LIMIT_RANGE.max ? limit : LIMIT_RANGE.fallback;
      },
      metric: emitMetric,
    },
    day,
  );
}
