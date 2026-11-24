import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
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
      limits: async () => {
        const out = await ssm.send(new GetParametersCommand({ Names: [process.env.PARAM_DAILY_LIMIT!, process.env.PARAM_DAILY_LIMIT_PLUS!] }));
        const read = (name: string, fallback: number) => {
          const limit = Number(out.Parameters?.find((p) => p.Name === name)?.Value);
          return Number.isInteger(limit) && limit >= LIMIT_RANGE.min && limit <= LIMIT_RANGE.max ? limit : fallback;
        };
        return { free: read(process.env.PARAM_DAILY_LIMIT!, LIMIT_RANGE.fallback), plus: read(process.env.PARAM_DAILY_LIMIT_PLUS!, LIMIT_RANGE.plusFallback) };
      },
      metric: emitMetric,
    },
    day,
  );
}
