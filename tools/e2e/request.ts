import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { GetFunctionConfigurationCommand, LambdaClient, ListFunctionsCommand } from '@aws-sdk/client-lambda';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { MAX_REQUEST_OUTPUT_TOKENS, type ModelChoice } from '../../api/src/relay/relay.js';

/**
 * platform REQ-REQUESTS AC-1 on the dev environment's Bedrock: the request prompt (platform core-prompt
 * `common/request/system`, read from the yorisoi-platform folder next to this one) turns the five sentences, in the
 * four languages, into the requests AC-1 names. It calls the model the dev relay uses for `kind: request` (the hint
 * maker's, `/yorisoi-ai-relay/dev/model-hints`) the way the relay does (Converse, system and user, 300 tokens).
 * About 20 calls. `--platform <dir>` reads the prompt from another folder.
 */
const region = 'ap-northeast-1';
const args = process.argv.slice(2);
const platformDir = args.includes('--platform')
  ? args[args.indexOf('--platform') + 1]!
  : fileURLToPath(new URL('../../../yorisoi-platform', import.meta.url));
const promptPath = `${platformDir}/core-prompt/src/main/resources/yorisoi/prompts/common/request/system.md`;
// The template's comment is the file's note to its readers; the prompt has no other tags.
const system = readFileSync(promptPath, 'utf8').replace(/\{\{![\s\S]*?\}\}/g, '').trim();

const lambda = new LambdaClient({ region });
const relayFn = ((await lambda.send(new ListFunctionsCommand({}))).Functions ?? []).find((f) => f.FunctionName?.startsWith('YorisoiAiRelay-dev-Relay'));
if (!relayFn?.FunctionName) throw new Error('the dev relay is not deployed');
const models = JSON.parse((await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: relayFn.FunctionName }))).Environment?.Variables?.MODELS ?? '[]') as ModelChoice[];
const id = (await new SSMClient({ region }).send(new GetParameterCommand({ Name: '/yorisoi-ai-relay/dev/model-hints' }))).Parameter?.Value;
const model = models.find((m) => m.id === id);
if (!model) throw new Error(`the hint maker's model ${id} is not on the relay's list`);
const bedrock = new BedrockRuntimeClient({ region });

interface Answer {
  kind: string | null;
  conditions: { code: string; value?: string }[];
  within_minutes: number | null;
  unsupported: string[];
}

interface Case {
  texts: string[];
  kind: string | null;
  cuisine?: string;
  within?: number;
  unsupported?: boolean;
}

// AC-1, in Japanese, English, Simplified Chinese and Korean (F-15).
const cases: Case[] = [
  { texts: ['お腹すいた', "I'm hungry", '肚子饿了', '배고파'], kind: 'meal' },
  { texts: ['ラーメン食べたい、5分以内で', 'I want ramen, within 5 minutes', '想吃拉面，5分钟以内', '라멘 먹고 싶어, 5분 이내로'], kind: 'meal', cuisine: 'ramen', within: 5 },
  { texts: ['静かなカフェ', 'A quiet café', '安静的咖啡馆', '조용한 카페'], kind: 'cafe', unsupported: true },
  { texts: ['トイレどこ', 'Where is the toilet?', '厕所在哪里', '화장실 어디야'], kind: 'toilets' },
  { texts: ['明日の天気は？', "What's the weather tomorrow?", '明天天气怎么样？', '내일 날씨는?'], kind: null },
];

function problems(a: Answer, c: Case): string[] {
  const out: string[] = [];
  if (a.kind !== c.kind) out.push(`kind ${a.kind}`);
  const cuisine = a.conditions?.find((x) => x.code === 'cuisine')?.value;
  if (cuisine !== c.cuisine) out.push(`cuisine ${cuisine}`);
  if ((a.within_minutes ?? undefined) !== c.within) out.push(`within ${a.within_minutes}`);
  if (Boolean(a.unsupported?.length) !== Boolean(c.unsupported)) out.push(`unsupported ${JSON.stringify(a.unsupported)}`);
  return out;
}

console.log(`model ${model.id} (${model.profile})`);
let failed = 0;
let inputTokens = 0;
let outputTokens = 0;
for (const c of cases) {
  for (const text of c.texts) {
    const started = Date.now();
    const out = await bedrock.send(
      new ConverseCommand({
        modelId: model.profile,
        system: [{ text: system }],
        messages: [{ role: 'user', content: [{ text }] }],
        inferenceConfig: { maxTokens: MAX_REQUEST_OUTPUT_TOKENS },
      }),
    );
    inputTokens += out.usage?.inputTokens ?? 0;
    outputTokens += out.usage?.outputTokens ?? 0;
    const reply = (out.output?.message?.content ?? []).flatMap((b) => (b.text !== undefined ? [b.text] : [])).join('').trim();
    let found: string[];
    try {
      found = problems(JSON.parse(reply) as Answer, c);
    } catch {
      found = ['not JSON'];
    }
    if (found.length) failed++;
    console.log(`${found.length ? 'FAIL' : 'PASS'} ${text} → ${reply}${found.length ? `  (${found.join(', ')})` : ''}  ${Date.now() - started}ms`);
  }
}
const usd = (inputTokens * model.price.inputPerMTok + outputTokens * model.price.outputPerMTok) / 1e6;
console.log(`${failed === 0 ? 'all passed' : `${failed} failed`}; tokens in ${inputTokens} out ${outputTokens} (about ${usd.toFixed(4)} USD)`);
process.exitCode = failed === 0 ? 0 : 1;
