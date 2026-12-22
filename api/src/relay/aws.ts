import { randomBytes } from 'node:crypto';
import { BedrockRuntimeClient, ConverseCommand, type ContentBlock, type Message, type StopReason, type Tool, type ToolChoice } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { PlayIntegrity, type ServiceAccount } from './integrity.js';
import { PlayBilling } from './play-billing.js';
import { AGENT_TOOLS } from '@yorisoi-console/protocol/agent-tools';
import { REFS_DEFAULTS, type AgentCall, type AgentMessage, type AgentReply, type ModelChoice, type ModelReply, type RefsAnswer, type RefsSettings, type RelayPorts, type Settings } from './relay.js';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** The daily limits the operator may set (API-AI-RELAY R-2, R-14), and what is used otherwise. */
export const LIMIT_RANGE = { min: 5, max: 300, fallback: 30, plusFallback: 200 } as const;
/** The most rewrites after a review the operator may set (platform TALK-QUALITY C-12). */
export const REVIEW_ROUNDS_RANGE = { min: 0, max: 5 } as const;
const SETTINGS_SECONDS = 300;

/** What a bad value falls back to: the configured budget, and the configured models and defaults. */
export interface SettingDefaults {
  monthlyBudgetUsd: number;
  models: ModelChoice[];
  /** The speaker's (`guide`・`chat`). */
  model: string;
  /** The preparer's (`agent`; platform AGENT A-16). */
  agentModel: string;
  /** The hint maker's (`hints`; AGENT A-16). */
  hintsModel: string;
  /** The reviewer's (`review`; TALK-QUALITY C-9). */
  reviewModel: string;
  /** The most rewrites after a review (TALK-QUALITY C-12). */
  reviewMaxRounds: number;
}

/** Checks the operator's values; a bad one is replaced and reported (R-5, R-14). */
export function readSettings(
  raw: {
    dailyLimit?: string;
    plusLimit?: string;
    monthlyBudgetUsd?: string;
    model?: string;
    agentModel?: string;
    hintsModel?: string;
    reviewModel?: string;
    reviewMaxRounds?: string;
    refs?: string;
  },
  defaults: SettingDefaults,
  metric: (name: string, value: number) => void,
): Settings {
  const inRange = (n: number) => Number.isInteger(n) && n >= LIMIT_RANGE.min && n <= LIMIT_RANGE.max;
  const limit = Number(raw.dailyLimit);
  const limitOk = inRange(limit);
  // たっぷりプラン's limit may be left unset: its default is used then (R-14).
  const plus = Number(raw.plusLimit);
  const plusOk = raw.plusLimit === undefined || inRange(plus);
  const budget = Number(raw.monthlyBudgetUsd);
  const budgetOk = Number.isFinite(budget) && budget > 0;
  const find = (id: string | undefined) => defaults.models.find((m) => m.id === id);
  const chosen = find(raw.model);
  // The preparer's and the hint maker's parameters may be left unset: their defaults are used then (R-14).
  const agentChosen = raw.agentModel === undefined ? find(defaults.agentModel) : find(raw.agentModel);
  const hintsChosen = raw.hintsModel === undefined ? find(defaults.hintsModel) : find(raw.hintsModel);
  // The reviewer's model and the rounds may be left unset too (TALK-QUALITY C-9・C-12).
  const reviewChosen = raw.reviewModel === undefined ? find(defaults.reviewModel) : find(raw.reviewModel);
  const rounds = Number(raw.reviewMaxRounds);
  const roundsOk = raw.reviewMaxRounds === undefined || (Number.isInteger(rounds) && rounds >= REVIEW_ROUNDS_RANGE.min && rounds <= REVIEW_ROUNDS_RANGE.max);
  const refs = readRefs(raw.refs);
  metric('InvalidSetting', limitOk && plusOk && budgetOk && chosen && agentChosen && hintsChosen && reviewChosen && roundsOk && refs ? 0 : 1);
  return {
    dailyLimit: limitOk ? limit : LIMIT_RANGE.fallback,
    plusLimit: raw.plusLimit !== undefined && plusOk ? plus : LIMIT_RANGE.plusFallback,
    monthlyBudgetUsd: budgetOk ? budget : defaults.monthlyBudgetUsd,
    model: chosen ?? find(defaults.model)!,
    agentModel: agentChosen ?? find(defaults.agentModel)!,
    hintsModel: hintsChosen ?? find(defaults.hintsModel)!,
    reviewModel: reviewChosen ?? find(defaults.reviewModel)!,
    reviewMaxRounds: raw.reviewMaxRounds !== undefined && roundsOk ? rounds : defaults.reviewMaxRounds,
    refs: refs ?? REFS_DEFAULTS,
  };
}

/**
 * POST /v1/refs's parameter, `{"on": false, "daily": 2000, "perInstall": 100}` (REQ-SPOT-REFERENCES F-35・F-36);
 * unset is off with the defaults, a bad value is off too (undefined, reported).
 */
export function readRefs(raw: string | undefined): RefsSettings | undefined {
  if (raw === undefined) return REFS_DEFAULTS;
  try {
    const v = JSON.parse(raw) as Partial<RefsSettings>;
    const count = (n: unknown, max: number) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= max;
    if (typeof v.on === 'boolean' && count(v.daily, 100_000) && count(v.perInstall, 1_000)) return { on: v.on, daily: v.daily!, perInstall: v.perInstall! };
  } catch {
    // reported below
  }
  return undefined;
}

/** A CloudWatch metric in the embedded metric format, one line in the log. */
export function emitMetric(name: string, value: number) {
  console.log(
    JSON.stringify({
      _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'YorisoiAiRelay', Dimensions: [['Env']], Metrics: [{ Name: name, Unit: 'None' }] }] },
      Env: process.env.RELAY_ENV ?? 'dev',
      [name]: value,
    }),
  );
}

async function secret(client: SecretsManagerClient, id: string): Promise<string> {
  const out = await client.send(new GetSecretValueCommand({ SecretId: id }));
  if (!out.SecretString) throw new Error(`secret ${id} is empty`);
  return out.SecretString;
}

let cached: Promise<RelayPorts> | undefined;

/** The ports from the Lambda's environment, made once per container. */
export function awsPorts(): Promise<RelayPorts> {
  cached ??= build();
  return cached;
}

async function build(): Promise<RelayPorts> {
  const region = env('AWS_REGION');
  const secrets = new SecretsManagerClient({ region });
  const ssm = new SSMClient({ region });
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } });
  const installKey = process.env.INSTALL_KEY ?? (await secret(secrets, env('INSTALL_KEY_SECRET_ARN')));
  const integrity = process.env.INTEGRITY_SECRET_ID ? new PlayIntegrity(JSON.parse(await secret(secrets, process.env.INTEGRITY_SECRET_ID)) as ServiceAccount) : undefined;
  // R-20: its own service account, put in by hand; until then POST /v1/plan answers upstream_error.
  const billing = await playBilling(secrets, process.env.PLAY_BILLING_SECRET_ID);
  const bedrock = new BedrockRuntimeClient({ region });
  const limitParam = env('PARAM_DAILY_LIMIT');
  const plusLimitParam = env('PARAM_DAILY_LIMIT_PLUS');
  const budgetParam = env('PARAM_MONTHLY_BUDGET');
  const modelParam = env('PARAM_MODEL');
  const agentModelParam = env('PARAM_MODEL_AGENT');
  const hintsModelParam = env('PARAM_MODEL_HINTS');
  const reviewModelParam = env('PARAM_MODEL_REVIEW');
  const reviewRoundsParam = env('PARAM_REVIEW_MAX_ROUNDS');
  const refsParam = env('PARAM_REFS');
  const refsFunction = process.env.REFS_FUNCTION;
  const lambda = refsFunction ? new LambdaClient({ region }) : undefined;
  const defaults: SettingDefaults = {
    monthlyBudgetUsd: Number(env('DEFAULT_MONTHLY_BUDGET_USD')),
    models: JSON.parse(env('MODELS')) as ModelChoice[],
    model: env('DEFAULT_MODEL'),
    agentModel: env('DEFAULT_MODEL_AGENT'),
    hintsModel: env('DEFAULT_MODEL_HINTS'),
    reviewModel: env('DEFAULT_MODEL_REVIEW'),
    reviewMaxRounds: Number(env('DEFAULT_REVIEW_MAX_ROUNDS')),
  };

  let settings: { value: Settings; until: number } | undefined;
  return {
    db,
    table: env('TABLE_NAME'),
    now: () => new Date(),
    random: (bytes) => randomBytes(bytes).toString('base64url'),
    installKey,
    packages: env('PACKAGES').split(','),
    settings: async () => {
      if (settings && settings.until > Date.now()) return settings.value;
      const out = await ssm.send(new GetParametersCommand({ Names: [limitParam, plusLimitParam, budgetParam, modelParam, agentModelParam, hintsModelParam, reviewModelParam, reviewRoundsParam, refsParam] }));
      const value = (name: string) => out.Parameters?.find((p) => p.Name === name)?.Value;
      const read = readSettings(
        {
          dailyLimit: value(limitParam),
          plusLimit: value(plusLimitParam),
          monthlyBudgetUsd: value(budgetParam),
          model: value(modelParam),
          agentModel: value(agentModelParam),
          hintsModel: value(hintsModelParam),
          reviewModel: value(reviewModelParam),
          reviewMaxRounds: value(reviewRoundsParam),
          refs: value(refsParam),
        },
        defaults,
        emitMetric,
      );
      settings = { value: read, until: Date.now() + SETTINGS_SECONDS * 1000 };
      return read;
    },
    ...(integrity ? { verifyIntegrity: (token, expect) => integrity.verify(token, expect) } : {}),
    // The Python function shares the batch's checks and text (REQ-SPOT-REFERENCES F-31).
    ...(lambda && refsFunction
      ? {
          findRefs: async (tile: string, spot: string): Promise<RefsAnswer> => {
            const out = await lambda.send(new InvokeCommand({ FunctionName: refsFunction, Payload: new TextEncoder().encode(JSON.stringify({ tile, spot })) }));
            const text = new TextDecoder().decode(out.Payload);
            if (out.FunctionError) throw new Error(`refs function: ${out.FunctionError} ${text.slice(0, 300)}`);
            return JSON.parse(text) as RefsAnswer;
          },
        }
      : {}),
    // Converse speaks to every model on the list the same way (R-5); thinking stays off, its default.
    generate: async (model, system, user, maxTokens): Promise<ModelReply> => {
      const out = await bedrock.send(
        new ConverseCommand({
          modelId: model.profile,
          system: [{ text: system }],
          messages: [{ role: 'user', content: [{ text: user }] }],
          inferenceConfig: { maxTokens },
        }),
      );
      const text = (out.output?.message?.content ?? [])
        .flatMap((block) => (block.text !== undefined ? [block.text] : []))
        .join('')
        .trim();
      return { text, stop: stopOf(out.stopReason), inputTokens: out.usage?.inputTokens ?? 0, outputTokens: out.usage?.outputTokens ?? 0 };
    },
    converse: async (model, call, maxTokens): Promise<AgentReply> => {
      const out = await bedrock.send(new ConverseCommand(agentRequest(model, call, maxTokens)));
      // Only the tools come back; the model's words are dropped (platform AGENT A-15).
      const toolUses = (out.output?.message?.content ?? []).flatMap((block) =>
        block.toolUse?.toolUseId && block.toolUse.name
          ? [{ id: block.toolUse.toolUseId, name: block.toolUse.name, input: (block.toolUse.input ?? {}) as Record<string, unknown> }]
          : [],
      );
      return { toolUses, stop: stopOf(out.stopReason), inputTokens: out.usage?.inputTokens ?? 0, outputTokens: out.usage?.outputTokens ?? 0 };
    },
    tools: AGENT_TOOLS,
    metric: emitMetric,
    ...(billing ? { purchases: { check: (pkg, token) => billing.check(pkg, token), acknowledge: (pkg, id, token) => billing.acknowledge(pkg, id, token) } } : {}),
    plusProducts: env('PLUS_PRODUCTS').split(','),
    acceptTestPurchases: process.env.ACCEPT_TEST_PURCHASES === 'true',
  };
}

/**
 * The Play billing client, when its secret is there and holds a service account key (R-20). Without one,
 * only POST /v1/plan fails (upstream_error); the rest of the relay goes on, and the operator is told.
 */
async function playBilling(secrets: SecretsManagerClient, id: string | undefined): Promise<PlayBilling | undefined> {
  if (!id) return undefined;
  let raw: string;
  try {
    raw = await secret(secrets, id);
  } catch (e) {
    if ((e as { name?: string })?.name === 'ResourceNotFoundException') return undefined;
    throw e;
  }
  const account = parseAccount(raw);
  if (!account) {
    console.error(JSON.stringify({ event: 'error', error: 'PlayBillingSecret', message: 'The secret is not a service account key (JSON with client_email and private_key)' }));
    emitMetric('InvalidSetting', 1);
    return undefined;
  }
  return new PlayBilling(account);
}

/** A service account key, or undefined when the text isn't one. */
export function parseAccount(raw: string): ServiceAccount | undefined {
  try {
    const v = JSON.parse(raw) as Partial<ServiceAccount>;
    return typeof v?.client_email === 'string' && typeof v.private_key === 'string' ? (v as ServiceAccount) : undefined;
  } catch {
    return undefined;
  }
}

/** Bedrock's stop reason as the relay's: cut off, refused, or done (a tool use is done). */
function stopOf(reason: StopReason | undefined): ModelReply['stop'] {
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max_tokens';
  if (reason === 'content_filtered' || reason === 'guardrail_intervened') return 'refusal';
  return 'end';
}

/**
 * The Converse request for one preparer's turn (platform AGENT A-11・A-15): the relay's own definitions as
 * toolConfig, and on the last turn a tool the model must use. Claude takes the tool by its name; the other
 * models on the list take 「any」 (both checked on Bedrock in Tokyo, AGENT A-16).
 */
export function agentRequest(model: ModelChoice, call: AgentCall, maxTokens: number) {
  const tools: Tool[] = call.tools.map((d) => ({ toolSpec: { name: d.name, description: d.description, inputSchema: { json: d.inputSchema as never } } }));
  let toolChoice: ToolChoice | undefined;
  if (call.mustUse) {
    toolChoice = call.tools.length === 1 && model.profile.includes('anthropic') ? { tool: { name: call.tools[0]!.name } } : { any: {} };
  }
  const messages: Message[] = call.messages.map((m: AgentMessage): Message => {
    switch (m.role) {
      case 'user':
        return { role: 'user', content: [{ text: m.text }] };
      case 'assistant':
        return { role: 'assistant', content: m.toolUses.map((u): ContentBlock => ({ toolUse: { toolUseId: u.id, name: u.name, input: u.input as never } })) };
      case 'tool':
        return { role: 'user', content: m.results.map((r): ContentBlock => ({ toolResult: { toolUseId: r.id, content: [{ text: r.text }] } })) };
    }
  });
  return {
    modelId: model.profile,
    system: [{ text: call.system }],
    messages,
    toolConfig: { tools, ...(toolChoice ? { toolChoice } : {}) },
    inferenceConfig: { maxTokens },
  };
}
