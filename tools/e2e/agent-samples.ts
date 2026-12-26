import { CloudFormationClient, DescribeStackResourcesCommand, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { utf8 } from '@yorisoi-console/protocol';
import { zipSync } from 'fflate';
import { ulid } from '../../api/src/console/util.js';
import { createKey, signPackage } from '../../web/src/publisher-crypto.js';

/**
 * The preparer's samples on the dev environment (DES-016, platform AGENT AC-12): a channel that plans passes the
 * machine review with `agentPlan`, the operator starts the review and the preparer's samples (calling the console
 * Lambda as API Gateway would), AgentSamples runs the preparer on the sample places with the operator's Bedrock, and
 * the threads and the speaker's sample prompts come back. Then the test data is removed. The run's AI calls are real
 * (about 15 at most).
 */
const region = 'ap-northeast-1';
const stack = 'YorisoiConsole-dev';
const cfn = new CloudFormationClient({ region });
const outputs = new Map(((await cfn.send(new DescribeStacksCommand({ StackName: stack }))).Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
const resources = (await cfn.send(new DescribeStackResourcesCommand({ StackName: stack }))).StackResources ?? [];
const consoleFn = resources.find((r) => r.ResourceType === 'AWS::Lambda::Function' && r.LogicalResourceId?.startsWith('ConsoleConsoleApi'))!.PhysicalResourceId!;
const table = outputs.get('TableName')!;
const bucket = outputs.get('IntakeBucketName')!;
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const lambda = new LambdaClient({ region });
const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function invoke(sub: string, groups: string, method: string, path: string, options: { body?: unknown; ifMatch?: number } = {}) {
  const event = {
    rawPath: path,
    headers: options.ifMatch !== undefined ? { 'if-match': `"${options.ifMatch}"` } : {},
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    requestContext: { requestId: 'e2e-agent-samples', http: { method }, authorizer: { jwt: { claims: { sub, 'cognito:groups': groups } } } },
  };
  const res = await lambda.send(new InvokeCommand({ FunctionName: consoleFn, Payload: utf8.encode(JSON.stringify(event)) }));
  const out = JSON.parse(utf8.decode(res.Payload!));
  const body = out.body ? JSON.parse(out.body) : undefined;
  if (out.statusCode >= 400) throw new Error(`${method} ${path}: ${out.statusCode} ${out.body}`);
  return body;
}

const { key } = await createKey('e2e-agent-samples-passphrase');
const publisherSub = `e2e-publisher-${Date.now()}`;
const operatorSub = `e2e-operator-${Date.now()}`;
const publisherId = ulid();
const channelId = `e2e-agent-${Date.now().toString(36)}`;
const sid = ulid();
const now = new Date().toISOString();
const manifest = {
  format: 1, activities: ['walk'], id: channelId, version: 1, publisher: key.accountId,
  name: '福井の季節', summary: '福井の暦と季節と暮らしを話します', lang: 'ja', greeting: '出かけましょう。',
  talk: { level: 'normal', events: { spot: true, revisit: false, milestone: false, rest: false, start: true, finish: true } },
  spots: { prefer: [], skip: [] }, guide: { length: 'short' }, mood: { tone: false, sound: 'auto' },
  agent: { mode: 'plan', scenes: ['calendar', 'season', 'livelihood', 'events'], paths: ['calendar>season', 'calendar>livelihood>events'] },
};
const zip = (await signPackage(zipSync({ 'channel.json': enc.encode(JSON.stringify(manifest)) }), key, { channel: channelId })).zip;
const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));

const seeded = [
  { PK: `USER#${publisherSub}`, SK: 'USER', type: 'user', publisherId },
  { PK: `PUB#${publisherId}`, SK: 'PUB', type: 'publisher', roles: ['publisher'], publisherId, displayName: '通しの確認の配信元', status: 'active', activeAccountId: key.accountId, channelCount: 1, rev: 2, createdAt: now, updatedAt: now },
  { PK: `CH#${channelId}`, SK: 'CH', type: 'channel', channelId, publisherId, status: 'active', rev: 1, pendingSubmissionId: sid, createdAt: now, updatedAt: now, GSI1PK: `PUB#${publisherId}`, GSI1SK: `CH#${channelId}` },
  {
    PK: `CH#${channelId}`, SK: `SUB#${sid}`, type: 'submission', submissionId: sid, channelId, publisherId, accountId: key.accountId,
    state: 'uploading', intakeKey: `intake/${channelId}/${sid}.zip`, iconIntakeKey: `intake/${channelId}/${sid}.png`, description: '通しの確認', rev: 1, createdAt: now, updatedAt: now,
  },
];

try {
  for (const Item of seeded) await db.send(new PutCommand({ TableName: table, Item }));
  const s3 = new S3Client({ region });
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `intake/${channelId}/${sid}.zip`, Body: zip, ContentType: 'application/zip' }));
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `intake/${channelId}/${sid}.png`, Body: png, ContentType: 'image/png' }));

  // 1. The machine review, which says the channel plans.
  let sub: Record<string, unknown> = {};
  for (let t = Date.now(); Date.now() - t < 120_000; await sleep(2000)) {
    sub = (await db.send(new GetCommand({ TableName: table, Key: { PK: `CH#${channelId}`, SK: `SUB#${sid}` }, ConsistentRead: true }))).Item!;
    if (sub.state !== 'uploading') break;
  }
  console.log('machine review:', sub.state);
  if (sub.state !== 'awaiting_review') throw new Error(JSON.stringify(sub.validation));
  const prompts = await invoke(operatorSub, '[operator]', 'GET', `/api/admin/channels/${channelId}/submissions/${sid}/sample-prompts`);
  console.log('agentPlan:', prompts.agentPlan);

  // 2. The operator starts the review and the preparer's samples.
  await invoke(operatorSub, '[operator]', 'POST', `/api/admin/channels/${channelId}/submissions/${sid}/start`, { ifMatch: Number(sub.rev) });
  const { runId } = await invoke(operatorSub, '[operator]', 'POST', `/api/admin/channels/${channelId}/submissions/${sid}/agent-samples`, { body: {} });
  console.log('started:', runId);
  let run: Record<string, any> = {};
  for (let t = Date.now(); Date.now() - t < 360_000; await sleep(5000)) {
    const list = await invoke(operatorSub, '[operator]', 'GET', `/api/admin/channels/${channelId}/submissions/${sid}/agent-samples`);
    run = list.items.find((r: { runId: string }) => r.runId === runId) ?? {};
    if (run.state !== 'running') break;
  }
  console.log('run:', run.state, run.error ?? '');
  if (run.state !== 'done') throw new Error(JSON.stringify(run));

  // 3. What the reviewer sees.
  const result = run.result;
  console.log('date:', result.date, '| models:', result.models.agent, result.models.hints);
  for (const p of result.places) {
    console.log(`  ${p.activity} ${p.label} ${p.name ?? p.code}: ${p.outcome}${p.reason ? ` (${p.reason})` : ''}`, p.record ? `| AI ${p.record.calls}・${p.record.toolCalls.join(',')}・${p.record.ms} ms` : '');
    for (const t of p.threads ?? []) {
      console.log(`    ${t.path}`);
      for (const s of t.steps) console.log(`      - ${s.topic}${s.bridge ? `（${s.bridge}）` : ''}: ${s.facts.filter((f: { role: string }) => f.role === 'fact').map((f: { text: string; source?: string }) => `${f.text}［${f.source ?? ''}］`).join(' / ')}`);
    }
  }
  console.log('speaker sample prompts:', result.samplePrompts.scenarios.length);
  // A run that made nothing is «done» too: the tools failing at every place went unseen until 2026-12-27.
  if (!result.places.some((p: { outcome: string }) => p.outcome === 'ready')) throw new Error('no place got threads');
} finally {
  const rest = await db.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `CH#${channelId}` } }));
  for (const item of [...(rest.Items ?? []), ...seeded]) await db.send(new DeleteCommand({ TableName: table, Key: { PK: item.PK, SK: item.SK } }));
  console.log('cleaned up', channelId);
}
