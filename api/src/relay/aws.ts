import { randomBytes } from 'node:crypto';
import { BedrockRuntimeClient, ConverseCommand, type ContentBlock, type Message, type StopReason, type Tool, type ToolChoice } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { PlayIntegrity, type ServiceAccount } from './integrity.js';
import { AGENT_TOOLS } from '@yorisoi-console/protocol/agent-tools';
import type { AgentCall, AgentMessage, AgentReply, ModelChoice, ModelReply, RelayPorts, Settings } from './relay.js';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** The daily limit the operator may set (API-AI-RELAY R-14), and what is used otherwise. */
export const LIMIT_RANGE = { min: 5, max: 100, fallback: 100 } as const;
const SETTINGS_SECONDS = 300;

/** What a bad value falls back to: the configured budget, and the configured models and defaults. */
export interface SettingDefaults {
  monthlyBudgetUsd: number;
  models: ModelChoice[];
  /** The speaker's (`guide`・`chat`). */
  model: string;
  /** The preparer's (`agent`; platform ADR-AGENT A-16). */
  agentModel: string;
  /** The hint maker's (`hints`; ADR-AGENT A-16). */
  hintsModel: string;
}

/** Checks the operator's values; a bad one is replaced and reported (R-5, R-14). */
export function readSettings(
  raw: { dailyLimit?: string; monthlyBudgetUsd?: string; model?: string; agentModel?: string; hintsModel?: string },
  defaults: SettingDefaults,
  metric: (name: string, value: number) => void,
): Settings {
  const limit = Number(raw.dailyLimit);
  const limitOk = Number.isInteger(limit) && limit >= LIMIT_RANGE.min && limit <= LIMIT_RANGE.max;
  const budget = Number(raw.monthlyBudgetUsd);
  const budgetOk = Number.isFinite(budget) && budget > 0;
  const find = (id: string | undefined) => defaults.models.find((m) => m.id === id);
  const chosen = find(raw.model);
  // The preparer's and the hint maker's parameters may be left unset: their defaults are used then (R-14).
  const agentChosen = raw.agentModel === undefined ? find(defaults.agentModel) : find(raw.agentModel);
  const hintsChosen = raw.hintsModel === undefined ? find(defaults.hintsModel) : find(raw.hintsModel);
  metric('InvalidSetting', limitOk && budgetOk && chosen && agentChosen && hintsChosen ? 0 : 1);
  return {
    dailyLimit: limitOk ? limit : LIMIT_RANGE.fallback,
    monthlyBudgetUsd: budgetOk ? budget : defaults.monthlyBudgetUsd,
    model: chosen ?? find(defaults.model)!,
    agentModel: agentChosen ?? find(defaults.agentModel)!,
    hintsModel: hintsChosen ?? find(defaults.hintsModel)!,
  };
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
  const bedrock = new BedrockRuntimeClient({ region });
  const limitParam = env('PARAM_DAILY_LIMIT');
  const budgetParam = env('PARAM_MONTHLY_BUDGET');
  const modelParam = env('PARAM_MODEL');
  const agentModelParam = env('PARAM_MODEL_AGENT');
  const hintsModelParam = env('PARAM_MODEL_HINTS');
  const defaults: SettingDefaults = {
    monthlyBudgetUsd: Number(env('DEFAULT_MONTHLY_BUDGET_USD')),
    models: JSON.parse(env('MODELS')) as ModelChoice[],
    model: env('DEFAULT_MODEL'),
    agentModel: env('DEFAULT_MODEL_AGENT'),
    hintsModel: env('DEFAULT_MODEL_HINTS'),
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
      const out = await ssm.send(new GetParametersCommand({ Names: [limitParam, budgetParam, modelParam, agentModelParam, hintsModelParam] }));
      const value = (name: string) => out.Parameters?.find((p) => p.Name === name)?.Value;
      const read = readSettings(
        { dailyLimit: value(limitParam), monthlyBudgetUsd: value(budgetParam), model: value(modelParam), agentModel: value(agentModelParam), hintsModel: value(hintsModelParam) },
        defaults,
        emitMetric,
      );
      settings = { value: read, until: Date.now() + SETTINGS_SECONDS * 1000 };
      return read;
    },
    ...(integrity ? { verifyIntegrity: (token, expect) => integrity.verify(token, expect) } : {}),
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
      // Only the tools come back; the model's words are dropped (platform ADR-AGENT A-15).
      const toolUses = (out.output?.message?.content ?? []).flatMap((block) =>
        block.toolUse?.toolUseId && block.toolUse.name
          ? [{ id: block.toolUse.toolUseId, name: block.toolUse.name, input: (block.toolUse.input ?? {}) as Record<string, unknown> }]
          : [],
      );
      return { toolUses, stop: stopOf(out.stopReason), inputTokens: out.usage?.inputTokens ?? 0, outputTokens: out.usage?.outputTokens ?? 0 };
    },
    tools: AGENT_TOOLS,
    metric: emitMetric,
  };
}

/** Bedrock's stop reason as the relay's: cut off, refused, or done (a tool use is done). */
function stopOf(reason: StopReason | undefined): ModelReply['stop'] {
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max_tokens';
  if (reason === 'content_filtered' || reason === 'guardrail_intervened') return 'refusal';
  return 'end';
}

/**
 * The Converse request for one preparer's turn (platform ADR-AGENT A-11・A-15): the relay's own definitions as
 * toolConfig, and on the last turn a tool the model must use. Claude takes the tool by its name; the other
 * models on the list take 「any」 (both checked on Bedrock in Tokyo, ADR-AGENT A-16).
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
