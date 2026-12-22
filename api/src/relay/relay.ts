import { createHash, createHmac } from 'node:crypto';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { ToolDefinition } from '@yorisoi-console/protocol/agent-tools';
import type { PurchaseCheck } from './play-billing.js';

/**
 * The operator's AI relay (platform API-AI-RELAY): a session for a genuine app, today's count per
 * install, and one call to the model per narration, paid by the operator up to the daily limit.
 * Prompts and replies pass through and are never stored or logged (API-AI-RELAY R-13).
 */

export type RelayCode =
  | 'invalid_request'
  | 'nonce_invalid'
  | 'token_invalid'
  | 'integrity_failed'
  | 'plan_not_active'
  | 'input_too_long'
  | 'model_refused'
  | 'incomplete_output'
  | 'daily_limit_reached'
  | 'refs_limit_reached'
  | 'too_many_requests'
  | 'upstream_error'
  | 'relay_paused';

const STATUS: Record<RelayCode, number> = {
  invalid_request: 400,
  nonce_invalid: 400,
  token_invalid: 401,
  integrity_failed: 403,
  plan_not_active: 403,
  input_too_long: 413,
  model_refused: 422,
  incomplete_output: 422,
  daily_limit_reached: 429,
  refs_limit_reached: 429,
  too_many_requests: 429,
  upstream_error: 502,
  relay_paused: 503,
};

/** The plans of API-AI-RELAY R-2: free, counted per install, and たっぷりプラン, counted per subscription (R-16). */
export type Plan = 'free' | 'plus';

export interface Quota {
  limit: number;
  remaining: number;
  resetsAt: string;
  plan: Plan;
}

export class RelayError extends Error {
  constructor(
    readonly code: RelayCode,
    detail: string,
    readonly quota?: Quota,
  ) {
    super(detail);
  }

  get status() {
    return STATUS[this.code];
  }
}

/** A model the operator may switch to: its Bedrock inference profile and price (API-AI-RELAY R-5). */
export interface ModelChoice {
  id: string;
  profile: string;
  /** USD per million tokens, for the month's spend (R-10). */
  price: { inputPerMTok: number; outputPerMTok: number };
}

/** What the operator sets in Parameter Store (API-AI-RELAY R-5, R-14), already checked. */
export interface Settings {
  /** The free plan's daily limit (R-2, R-14). */
  dailyLimit: number;
  /** たっぷりプラン's daily limit (R-2, R-14). */
  plusLimit: number;
  monthlyBudgetUsd: number;
  /** The speaker's model (`guide`・`chat`). */
  model: ModelChoice;
  /** The preparer's model (`agent`; platform AGENT A-16). */
  agentModel: ModelChoice;
  /** The hint maker's model (`hints`; AGENT A-16). */
  hintsModel: ModelChoice;
  /** The reviewer's model (`review`; platform TALK-QUALITY C-9). */
  reviewModel: ModelChoice;
  /** The most rewrites after a review, 0–5; 0 is no review (TALK-QUALITY C-12). */
  reviewMaxRounds: number;
  /** POST /v1/refs (REQ-SPOT-REFERENCES F-35・F-36); off when left out. */
  refs?: RefsSettings;
}

/** Whether the relay looks for spots' articles, and how many spots a day in all and per install (F-35・F-36). */
export interface RefsSettings {
  on: boolean;
  daily: number;
  perInstall: number;
}

export const REFS_DEFAULTS: RefsSettings = { on: false, daily: 2000, perInstall: 100 };

/** What the relay's Python function (yorisoi-console tiles/on_request.py) answers for one spot. */
export type RefsAnswer = { status: 'found' | 'none'; refs: unknown[]; asked: boolean } | { error: string; message?: string };

/** A tool the preparer used, as the app sends it back and Bedrock gives it (AGENT A-11). */
export interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** One turn of the preparer's conversation, which the app keeps and sends whole each time (AGENT A-11). */
export type AgentMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; toolUses: ToolUse[] }
  | { role: 'tool'; results: { id: string; text: string }[] };

/** What the relay asks Bedrock for one preparer's turn. */
export interface AgentCall {
  system: string;
  messages: AgentMessage[];
  tools: ToolDefinition[];
  /** Whether the model must answer with a tool (the last turn; AGENT A-15). */
  mustUse: boolean;
}

export interface AgentReply {
  toolUses: ToolUse[];
  stop: 'end' | 'refusal' | 'max_tokens';
  inputTokens: number;
  outputTokens: number;
}

export interface ModelReply {
  text: string;
  stop: 'end' | 'refusal' | 'max_tokens';
  inputTokens: number;
  outputTokens: number;
}

export interface RelayPorts {
  db: DynamoDBDocumentClient;
  table: string;
  now: () => Date;
  /** `bytes` random bytes as base64url. */
  random: (bytes: number) => string;
  /** The key that turns install ids into the hashes kept (API-AI-RELAY AR-2). */
  installKey: string;
  /** Package names allowed to open a session. */
  packages: string[];
  settings: () => Promise<Settings>;
  /**
   * Checks a Play Integrity token against the package and request hash; returns why it fails, or
   * undefined when it passes. Absent on the development relay, which doesn't check (AR-4).
   */
  verifyIntegrity?: (token: string, expect: { packageName: string; requestHash: string; now: Date }) => Promise<string | undefined>;
  /** One call to the model; throws when the model's service fails. */
  generate: (model: ModelChoice, system: string, user: string, maxTokens: number) => Promise<ModelReply>;
  /** One preparer's turn with tools (Bedrock Converse's toolConfig); throws when the model's service fails. */
  converse: (model: ModelChoice, call: AgentCall, maxTokens: number) => Promise<AgentReply>;
  /** The tools' definitions by version (a copy of platform's agent-tools; AGENT A-45). */
  tools: Record<number, ToolDefinition[]>;
  /** A CloudWatch metric (embedded metric format); never carries prompts or ids. */
  metric: (name: string, value: number) => void;
  /** Google Play's subscriptions (R-15); absent until the relay has its service account (R-20). */
  purchases?: {
    check: (packageName: string, purchaseToken: string) => Promise<PurchaseCheck | undefined>;
    acknowledge: (packageName: string, productId: string, purchaseToken: string) => Promise<void>;
  };
  /** The subscriptions that are たっぷりプラン (R-21). */
  plusProducts: string[];
  /** Whether a license tester's purchase counts (R-19: the development relay only). */
  acceptTestPurchases: boolean;
  /** The search for one spot's article by place (REQ-SPOT-REFERENCES F-30〜F-33); absent where the relay has none. */
  findRefs?: (tile: string, spot: string) => Promise<RefsAnswer>;
}

/** The limits of API-AI-RELAY「長さの上限」. */
export const MAX_SYSTEM_CHARS = 8000;
export const MAX_USER_CHARS = 6000;
/** A bundle of chats (three topics in two or three parts each) is longer than one narration (TALK-QUALITY S-2). */
export const MAX_OUTPUT_TOKENS = 2048;
/** A review and a rewrite carry what was made besides the request (TALK-QUALITY C-1・C-3). */
export const MAX_REVIEW_USER_CHARS = 12000;
/** The hint maker reads up to 5 pages at once (platform AGENT A-18・A-45). */
export const MAX_HINTS_USER_CHARS = 12000;
/** A request is one sentence, and its answer one small JSON (platform REQ-REQUESTS F-13・N-3). */
export const MAX_REQUEST_USER_CHARS = 500;
export const MAX_REQUEST_OUTPUT_TOKENS = 300;
/** The preparer's whole conversation and its output (AGENT A-36・A-45). */
export const MAX_AGENT_CHARS = 16000;
export const MAX_AGENT_OUTPUT_TOKENS = 2048;
export const SESSIONS_PER_DAY = 5;
const NONCE_SECONDS = 300;
const TOKEN_SECONDS = 24 * 3600;
const QUOTA_DAYS = 7;
/** How long a narration's reviews and rewrites go uncounted (TALK-QUALITY C-10). */
const REVIEW_HOURS = 6;
/** A subscription's record is kept this long after it expires (R-13). */
const PLAN_DAYS = 30;
/**
 * While Google renews a subscription it can still say active with the last period's expiry; the plan then
 * holds this long, and the app sends the purchase again after it (R-18).
 */
const RENEWAL_MINUTES = 15;

const JST_MS = 9 * 3600 * 1000;
/** The day in Japan, `YYYY-MM-DD`; counts go back to zero at midnight there. */
export const dayOf = (now: Date) => new Date(now.getTime() + JST_MS).toISOString().slice(0, 10);
const monthOf = (now: Date) => dayOf(now).slice(0, 7);
/** The next midnight in Japan. */
export function resetsAt(now: Date): string {
  const [y, m, d] = dayOf(now).split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1) - JST_MS).toISOString();
}

const epoch = (date: Date) => Math.floor(date.getTime() / 1000);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('base64url');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isConditionFailure(e: unknown) {
  return e instanceof ConditionalCheckFailedException || (e as { name?: string })?.name === 'ConditionalCheckFailedException';
}

function object(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new RelayError('invalid_request', 'The body must be a JSON object');
  return body as Record<string, unknown>;
}

/** Whose calls a request counts: the install's on the free plan, the subscription's on たっぷりプラン (R-16). */
interface Caller {
  install: string;
  packageName: string;
  plan: Plan;
  /** The install's hash, or `P-` and the purchase token's hash. */
  counter: string;
}

const quotaKey = (counter: string, now: Date) => ({ PK: `QUOTA#${counter}`, SK: `DAY#${dayOf(now)}` });
const limitOf = (s: Settings, plan: Plan) => (plan === 'plus' ? s.plusLimit : s.dailyLimit);

async function quotaOf(ports: RelayPorts, caller: Caller, limit: number): Promise<Quota> {
  const now = ports.now();
  const item = (await ports.db.send(new GetCommand({ TableName: ports.table, Key: quotaKey(caller.counter, now) }))).Item;
  const used = Number(item?.count ?? 0);
  return { limit, remaining: Math.max(0, limit - used), resetsAt: resetsAt(now), plan: caller.plan };
}

/** POST /v1/session/challenge */
export async function challenge(ports: RelayPorts) {
  const now = ports.now();
  const nonce = ports.random(32);
  const expires = new Date(now.getTime() + NONCE_SECONDS * 1000);
  await ports.db.send(
    new PutCommand({ TableName: ports.table, Item: { PK: `NONCE#${nonce}`, SK: 'NONCE', expiresAt: expires.toISOString(), ttl: epoch(expires) } }),
  );
  return { nonce, expiresAt: expires.toISOString() };
}

/** POST /v1/session */
export async function session(ports: RelayPorts, body: unknown) {
  const b = object(body);
  const { installId, nonce, integrityToken } = b;
  const app = b.app as { package?: unknown; versionCode?: unknown } | undefined;
  if (typeof installId !== 'string' || !UUID.test(installId)) throw new RelayError('invalid_request', 'installId must be a UUID (v4)');
  if (typeof nonce !== 'string' || nonce.length === 0) throw new RelayError('invalid_request', 'nonce is required');
  if (integrityToken !== undefined && typeof integrityToken !== 'string') throw new RelayError('invalid_request', 'integrityToken must be a string');
  if (typeof app?.package !== 'string' || !Number.isInteger(app.versionCode)) throw new RelayError('invalid_request', 'app.package and app.versionCode are required');
  if (!ports.packages.includes(app.package)) throw new RelayError('integrity_failed', 'This app is not allowed');

  const now = ports.now();
  // A nonce is used once and only within its 5 minutes.
  try {
    await ports.db.send(
      new DeleteCommand({
        TableName: ports.table,
        Key: { PK: `NONCE#${nonce}`, SK: 'NONCE' },
        ConditionExpression: 'attribute_exists(PK) AND expiresAt > :now',
        ExpressionAttributeValues: { ':now': now.toISOString() },
      }),
    );
  } catch (e) {
    if (isConditionFailure(e)) throw new RelayError('nonce_invalid', 'The nonce is unknown, used or expired');
    throw e;
  }

  if (ports.verifyIntegrity) {
    if (!integrityToken) throw new RelayError('integrity_failed', 'integrityToken is required');
    const reason = await ports.verifyIntegrity(integrityToken, { packageName: app.package, requestHash: sha256(`${installId}.${nonce}`), now });
    if (reason) {
      ports.metric('IntegrityFailed', 1);
      throw new RelayError('integrity_failed', 'The app could not be verified');
    }
  }

  const install = createHmac('sha256', ports.installKey).update(installId, 'utf8').digest('base64url');
  const expiresDay = new Date(now.getTime() + 2 * 24 * 3600 * 1000);
  try {
    await ports.db.send(
      new UpdateCommand({
        TableName: ports.table,
        Key: { PK: `SESSIONS#${install}`, SK: `DAY#${dayOf(now)}` },
        UpdateExpression: 'ADD #n :one SET #ttl = :ttl',
        ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
        ExpressionAttributeNames: { '#n': 'count', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':max': SESSIONS_PER_DAY, ':ttl': epoch(expiresDay) },
      }),
    );
  } catch (e) {
    if (isConditionFailure(e)) throw new RelayError('too_many_requests', 'Too many sessions today');
    throw e;
  }

  const token = ports.random(32);
  const expires = new Date(now.getTime() + TOKEN_SECONDS * 1000);
  await ports.db.send(
    new PutCommand({
      TableName: ports.table,
      Item: { PK: `TOKEN#${sha256(token)}`, SK: 'TOKEN', install, package: app.package, expiresAt: expires.toISOString(), ttl: epoch(expires) },
    }),
  );
  // A new session starts free; the app sends its purchase again (POST /v1/plan, R-18).
  const { dailyLimit, reviewMaxRounds } = await ports.settings();
  return {
    token,
    expiresAt: expires.toISOString(),
    quota: await quotaOf(ports, { install, packageName: app.package, plan: 'free', counter: install }, dailyLimit),
    review: { maxRounds: reviewMaxRounds },
  };
}

/** The bearer token's key in the table. */
function tokenKey(authorization: string | undefined) {
  const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
  if (!token) throw new RelayError('token_invalid', 'A bearer token is required');
  return { PK: `TOKEN#${sha256(token)}`, SK: 'TOKEN' };
}

/**
 * Who a bearer token stands for. たっぷりプラン holds until the purchase's expiry as last checked; after it,
 * the session is free until the app sends the purchase again (R-18).
 */
async function callerOf(ports: RelayPorts, authorization: string | undefined): Promise<Caller> {
  const item = (await ports.db.send(new GetCommand({ TableName: ports.table, Key: tokenKey(authorization) }))).Item;
  const now = ports.now().toISOString();
  if (!item || String(item.expiresAt) <= now) throw new RelayError('token_invalid', 'The token is unknown or expired');
  const install = String(item.install);
  const packageName = String(item.package ?? '');
  if (typeof item.plan === 'string' && String(item.planExpiresAt) > now) return { install, packageName, plan: 'plus', counter: `P-${item.plan}` };
  return { install, packageName, plan: 'free', counter: install };
}

/** GET /v1/quota: today's count, and how many rewrites a review may ask for (TALK-QUALITY C-12). */
export async function quota(ports: RelayPorts, authorization: string | undefined): Promise<Quota & { review: { maxRounds: number } }> {
  const caller = await callerOf(ports, authorization);
  const s = await ports.settings();
  return { ...(await quotaOf(ports, caller, limitOf(s, caller.plan))), review: { maxRounds: s.reviewMaxRounds } };
}

/**
 * POST /v1/plan: the app's たっぷりプラン purchase, checked with Google Play and acknowledged (R-15). The
 * session's calls are then counted per subscription (R-16). Only the token's hash is kept (R-13).
 */
export async function plan(ports: RelayPorts, authorization: string | undefined, body: unknown) {
  const key = tokenKey(authorization);
  const caller = await callerOf(ports, authorization);
  const { purchaseToken, productId } = object(body);
  if (typeof purchaseToken !== 'string' || purchaseToken.length === 0 || purchaseToken.length > 4096) throw new RelayError('invalid_request', 'purchaseToken is required');
  if (typeof productId !== 'string' || !ports.plusProducts.includes(productId)) throw new RelayError('invalid_request', 'productId is not a plan');
  if (!caller.packageName) throw new RelayError('token_invalid', 'Open a new session');
  if (!ports.purchases) throw new RelayError('upstream_error', 'The relay cannot check purchases yet');

  const check = await ports.purchases.check(caller.packageName, purchaseToken);
  if (!check || !check.productIds.includes(productId)) throw new RelayError('invalid_request', 'The purchase is not this app’s plan');
  const now = ports.now();
  if (!check.active || !check.expiresAt || (check.test && !ports.acceptTestPurchases)) {
    ports.metric('PlanNotActive', 1);
    throw new RelayError('plan_not_active', 'The plan is not active');
  }
  if (!check.acknowledged) await ports.purchases.acknowledge(caller.packageName, productId, purchaseToken);

  const hash = sha256(purchaseToken);
  // Active as Google says, until its expiry or, while a renewal is pending, a little longer.
  const renewing = new Date(now.getTime() + RENEWAL_MINUTES * 60 * 1000);
  const expires = new Date(Math.max(new Date(check.expiresAt).getTime(), renewing.getTime()));
  const expiresAt = expires.toISOString();
  await ports.db.send(
    new PutCommand({
      TableName: ports.table,
      Item: {
        PK: `PLAN#${hash}`,
        SK: 'PLAN',
        package: caller.packageName,
        productId,
        expiresAt,
        checkedAt: now.toISOString(),
        ttl: epoch(expires) + PLAN_DAYS * 24 * 3600,
      },
    }),
  );
  await ports.db.send(
    new UpdateCommand({
      TableName: ports.table,
      Key: key,
      UpdateExpression: 'SET #p = :p, planExpiresAt = :e',
      ExpressionAttributeNames: { '#p': 'plan' },
      ExpressionAttributeValues: { ':p': hash, ':e': expiresAt },
    }),
  );
  ports.metric('PlanChecked', 1);
  const plus: Caller = { ...caller, plan: 'plus', counter: `P-${hash}` };
  return { plan: { name: 'plus', expiresAt }, quota: await quotaOf(ports, plus, (await ports.settings()).plusLimit) };
}

/** The uses the relay counts and logs (API-AI-RELAY `kind`; platform AGENT A-45). */
type Kind = 'guide' | 'chat' | 'hints' | 'agent' | 'review' | 'request';

/** Takes one of today's calls before calling, so parallel calls can't pass the limit. */
async function takeOne(ports: RelayPorts, caller: Caller, key: { PK: string; SK: string }, dailyLimit: number, keepUntil: number): Promise<number> {
  try {
    const out = await ports.db.send(
      new UpdateCommand({
        TableName: ports.table,
        Key: key,
        UpdateExpression: 'ADD #n :one SET #ttl = :ttl',
        ConditionExpression: 'attribute_not_exists(#n) OR #n < :limit',
        ExpressionAttributeNames: { '#n': 'count', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':limit': dailyLimit, ':ttl': keepUntil },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return Number(out.Attributes?.count ?? 1);
  } catch (e) {
    if (isConditionFailure(e)) throw new RelayError('daily_limit_reached', 'Today’s calls are used up', await quotaOf(ports, caller, dailyLimit));
    throw e;
  }
}

/**
 * One counted call: the month's budget, today's count (taken before calling and given back when the model's
 * service fails), the spend and the log. Prompts and replies are never stored or logged (R-13).
 */
async function counted<R extends { stop: ModelReply['stop']; inputTokens: number; outputTokens: number }>(
  ports: RelayPorts,
  caller: Caller,
  kind: Kind,
  pick: (s: Settings) => ModelChoice,
  call: (model: ModelChoice) => Promise<R>,
  /** Whether today's count is left alone: a review or rewrite of a narration (TALK-QUALITY C-10). */
  uncounted = false,
): Promise<{ reply: R; quota: Quota }> {
  const now = ports.now();
  const s = await ports.settings();
  const { monthlyBudgetUsd } = s;
  const dailyLimit = limitOf(s, caller.plan);
  const model = pick(s);
  const spendKey = { PK: 'SPEND', SK: `MONTH#${monthOf(now)}` };
  const spent = Number((await ports.db.send(new GetCommand({ TableName: ports.table, Key: spendKey }))).Item?.microUsd ?? 0) / 1e6;
  if (spent >= monthlyBudgetUsd) {
    ports.metric('RelayPaused', 1);
    throw new RelayError('relay_paused', 'The relay is paused for this month');
  }

  // Take one of today's calls before calling, so parallel calls can't pass the limit; give it back
  // when the model's service fails (API-AI-RELAY「回数の数え方」).
  const key = quotaKey(caller.counter, now);
  const keepUntil = epoch(new Date(now.getTime() + QUOTA_DAYS * 24 * 3600 * 1000));
  let used: number;
  if (uncounted) {
    used = dailyLimit - (await quotaOf(ports, caller, dailyLimit)).remaining;
  } else {
    used = await takeOne(ports, caller, key, dailyLimit, keepUntil);
  }

  const started = Date.now();
  let reply: R;
  try {
    reply = await call(model);
  } catch (e) {
    if (!uncounted) {
      await ports.db.send(
        new UpdateCommand({ TableName: ports.table, Key: key, UpdateExpression: 'ADD #n :minus', ExpressionAttributeNames: { '#n': 'count' }, ExpressionAttributeValues: { ':minus': -1 } }),
      );
    }
    ports.metric('UpstreamError', 1);
    // The service's own message (access, quota, throttling); it never repeats the prompt.
    console.error(JSON.stringify({ event: 'upstream_error', kind, model: model.id, error: (e as Error)?.name, status: (e as { status?: number })?.status, message: String((e as Error)?.message).slice(0, 300) }));
    throw new RelayError('upstream_error', 'The AI service failed');
  }

  const microUsd = Math.ceil(reply.inputTokens * model.price.inputPerMTok + reply.outputTokens * model.price.outputPerMTok);
  await ports.db.send(
    new UpdateCommand({
      TableName: ports.table,
      Key: key,
      UpdateExpression: 'ADD inputTokens :i, outputTokens :o SET #ttl = if_not_exists(#ttl, :ttl)',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':i': reply.inputTokens, ':o': reply.outputTokens, ':ttl': keepUntil },
    }),
  );
  const month = await ports.db.send(
    new UpdateCommand({ TableName: ports.table, Key: spendKey, UpdateExpression: 'ADD microUsd :c', ExpressionAttributeValues: { ':c': microUsd }, ReturnValues: 'UPDATED_NEW' }),
  );
  ports.metric('SpendRatio', Number(month.Attributes?.microUsd ?? 0) / 1e6 / monthlyBudgetUsd);
  ports.metric(uncounted ? 'UncountedCalls' : 'Calls', 1);
  // Counts and sizes only: never the prompt, the reply or the install (API-AI-RELAY R-13).
  console.log(JSON.stringify({ event: 'generate', kind, uncounted, model: model.id, stop: reply.stop, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, ms: Date.now() - started }));

  const left: Quota = { limit: dailyLimit, remaining: Math.max(0, dailyLimit - used), resetsAt: resetsAt(now), plan: caller.plan };
  if (reply.stop === 'refusal') throw new RelayError('model_refused', 'The AI declined', left);
  if (reply.stop === 'max_tokens') throw new RelayError('incomplete_output', 'The reply was cut off', left);
  return { reply, quota: left };
}

function tooLong(ports: RelayPorts, detail: string): never {
  ports.metric('InputTooLong', 1);
  throw new RelayError('input_too_long', detail);
}

const reviewKey = (id: string) => ({ PK: `REVIEW#${sha256(id)}`, SK: 'REVIEW' });

/**
 * Takes one of a narration's uncounted calls (TALK-QUALITY C-10): true when [reviewOf] is this caller's,
 * not expired, and has calls left (2n + 1: n + 1 reviews and n rewrites). Otherwise the call is counted.
 */
async function takeUncounted(ports: RelayPorts, caller: Caller, reviewOf: string): Promise<boolean> {
  try {
    await ports.db.send(
      new UpdateCommand({
        TableName: ports.table,
        Key: reviewKey(reviewOf),
        UpdateExpression: 'ADD #left :minus',
        ConditionExpression: 'attribute_exists(PK) AND #install = :i AND #left > :zero AND expiresAt > :now',
        ExpressionAttributeNames: { '#left': 'left', '#install': 'install' },
        ExpressionAttributeValues: { ':minus': -1, ':i': caller.install, ':zero': 0, ':now': ports.now().toISOString() },
      }),
    );
    return true;
  } catch (e) {
    if (isConditionFailure(e)) return false;
    throw e;
  }
}

/**
 * POST /v1/generate: one narration (`guide`・`chat`), one batch of hints (`hints`), one review of a narration
 * (`review`, TALK-QUALITY C-9) or one request turned into its JSON (`request`, platform REQ-REQUESTS F-13). A narration answers with a `reviewId` while reviews are on; its reviews and
 * rewrites carry it as `reviewOf` and go uncounted up to 2n + 1 calls (C-10・C-12).
 */
export async function generate(ports: RelayPorts, authorization: string | undefined, body: unknown) {
  const caller = await callerOf(ports, authorization);
  const { kind, system, user, reviewOf } = object(body);
  if (kind !== 'guide' && kind !== 'chat' && kind !== 'hints' && kind !== 'review' && kind !== 'request')
    throw new RelayError('invalid_request', 'kind must be guide, chat, hints, review or request');
  if (typeof system !== 'string' || typeof user !== 'string') throw new RelayError('invalid_request', 'system and user are required');
  if (reviewOf !== undefined && (typeof reviewOf !== 'string' || reviewOf.length === 0 || reviewOf.length > 64 || kind === 'hints' || kind === 'request'))
    throw new RelayError('invalid_request', 'reviewOf must be a narration’s reviewId');
  const maxUser =
    kind === 'hints' ? MAX_HINTS_USER_CHARS
    : kind === 'request' ? MAX_REQUEST_USER_CHARS
    : kind === 'review' || reviewOf !== undefined ? MAX_REVIEW_USER_CHARS
    : MAX_USER_CHARS;
  if (system.length > MAX_SYSTEM_CHARS || user.length > maxUser) tooLong(ports, `system is up to ${MAX_SYSTEM_CHARS} characters and user up to ${maxUser}`);
  const uncounted = typeof reviewOf === 'string' && (await takeUncounted(ports, caller, reviewOf));
  // A request is read by the hint maker's model, a short structured answer as hints are (REQ-REQUESTS N-3).
  const pick = (s: Settings) => (kind === 'hints' || kind === 'request' ? s.hintsModel : kind === 'review' ? s.reviewModel : s.model);
  const maxTokens = kind === 'request' ? MAX_REQUEST_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS;
  const { reply, quota } = await counted(ports, caller, kind, pick, (model) => ports.generate(model, system, user, maxTokens), uncounted);

  // A new narration (not a rewrite) may be reviewed and rewritten without counting (C-10).
  const { reviewMaxRounds } = await ports.settings();
  let reviewId: string | undefined;
  if ((kind === 'guide' || kind === 'chat') && reviewOf === undefined && reviewMaxRounds > 0) {
    reviewId = ports.random(16);
    const expires = new Date(ports.now().getTime() + REVIEW_HOURS * 3600 * 1000);
    await ports.db.send(
      new PutCommand({
        TableName: ports.table,
        Item: { ...reviewKey(reviewId), install: caller.install, left: 2 * reviewMaxRounds + 1, expiresAt: expires.toISOString(), ttl: epoch(expires) },
      }),
    );
  }
  return { text: reply.text, quota, usage: { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens }, ...(reviewId ? { reviewId } : {}) };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The conversation as sent, checked for its form, and the number of characters it holds. */
function messagesOf(raw: unknown): { messages: AgentMessage[]; chars: number } {
  if (!Array.isArray(raw) || raw.length === 0) throw new RelayError('invalid_request', 'messages must be a non-empty array');
  let chars = 0;
  const messages = raw.map((m, i): AgentMessage => {
    if (!isRecord(m)) throw new RelayError('invalid_request', `messages[${i}] must be an object`);
    if (m.role === 'user' && typeof m.text === 'string') {
      chars += m.text.length;
      return { role: 'user', text: m.text };
    }
    if (m.role === 'assistant' && Array.isArray(m.toolUses) && m.toolUses.length > 0) {
      const toolUses = m.toolUses.map((u, j): ToolUse => {
        if (!isRecord(u) || typeof u.id !== 'string' || typeof u.name !== 'string' || !isRecord(u.input))
          throw new RelayError('invalid_request', `messages[${i}].toolUses[${j}] is not a tool use`);
        chars += JSON.stringify(u.input).length;
        return { id: u.id, name: u.name, input: u.input };
      });
      return { role: 'assistant', toolUses };
    }
    if (m.role === 'tool' && Array.isArray(m.results) && m.results.length > 0) {
      const results = m.results.map((r, j) => {
        if (!isRecord(r) || typeof r.id !== 'string' || typeof r.text !== 'string') throw new RelayError('invalid_request', `messages[${i}].results[${j}] is not a tool result`);
        chars += r.text.length;
        return { id: r.id, text: r.text };
      });
      return { role: 'tool', results };
    }
    throw new RelayError('invalid_request', `messages[${i}] is not a user, assistant or tool turn`);
  });
  if (messages[0]!.role !== 'user') throw new RelayError('invalid_request', 'messages must start with the user');
  return { messages, chars };
}

/**
 * POST /v1/agent: one preparer's turn (platform AGENT A-11・A-15・A-45). The app sends the conversation,
 * the version of the tools' definitions and the names of the tools offered; the definitions are the relay's
 * own, so the app can't hand in a tool of its own. Only the tools the model asked for come back, never its words.
 */
export async function agent(ports: RelayPorts, authorization: string | undefined, body: unknown) {
  const caller = await callerOf(ports, authorization);
  const b = object(body);
  const { toolsVersion, tools: names, mustUse, system } = b;
  const definitions = typeof toolsVersion === 'number' ? ports.tools[toolsVersion] : undefined;
  if (!definitions) throw new RelayError('invalid_request', 'toolsVersion is unknown');
  if (!Array.isArray(names) || names.length === 0 || names.some((n) => typeof n !== 'string') || new Set(names).size !== names.length)
    throw new RelayError('invalid_request', 'tools must be distinct names');
  const tools = (names as string[]).map((n) => {
    const d = definitions.find((x) => x.name === n);
    if (!d) throw new RelayError('invalid_request', `${n} is not a tool of version ${toolsVersion}`);
    return d;
  });
  if (typeof mustUse !== 'boolean') throw new RelayError('invalid_request', 'mustUse must be true or false');
  if (typeof system !== 'string') throw new RelayError('invalid_request', 'system is required');
  const { messages, chars } = messagesOf(b.messages);
  if (system.length + chars > MAX_AGENT_CHARS) tooLong(ports, `the conversation is up to ${MAX_AGENT_CHARS} characters`);
  const { reply, quota } = await counted(ports, caller, 'agent', (s) => s.agentModel, (model) =>
    ports.converse(model, { system, messages, tools, mustUse }, MAX_AGENT_OUTPUT_TOKENS),
  );
  const offered = new Set(tools.map((t) => t.name));
  return {
    toolUses: reply.toolUses.filter((u) => offered.has(u.name)),
    quota,
    usage: { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens },
  };
}

const REFS_TILE = /^[0-9b-hjkmnp-z]{5}$/;
const REFS_SPOT = /^(node|way|relation)\/[1-9][0-9]{0,18}$/;

/**
 * POST /v1/refs: the Wikipedia article of a spot without one, looked for by place (platform REQ-SPOT-REFERENCES
 * F-26・F-29〜F-36). Only the tile and the spot's id come from the app; the Python function reads the rest from
 * the served tile. Not counted in today's calls (R-2): one of the install's spots for the day is taken before
 * asking, and the relay's count for the day goes up when Wikipedia was asked (F-35).
 */
export async function refs(ports: RelayPorts, authorization: string | undefined, body: unknown) {
  const caller = await callerOf(ports, authorization);
  const { tile, spot } = object(body);
  if (typeof tile !== 'string' || !REFS_TILE.test(tile) || typeof spot !== 'string' || !REFS_SPOT.test(spot))
    throw new RelayError('invalid_request', 'tile and spot are a geohash of 5 and a spot id');
  const s = (await ports.settings()).refs ?? REFS_DEFAULTS;
  if (!s.on || !ports.findRefs) return { status: 'off', refs: [] };

  const now = ports.now();
  const day = `DAY#${dayOf(now)}`;
  const ttl = epoch(new Date(now.getTime() + 2 * 24 * 3600 * 1000));
  try {
    await ports.db.send(
      new UpdateCommand({
        TableName: ports.table,
        Key: { PK: `REFS#${caller.install}`, SK: day },
        UpdateExpression: 'ADD #n :one SET #ttl = :ttl',
        ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
        ExpressionAttributeNames: { '#n': 'count', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':max': s.perInstall, ':ttl': ttl },
      }),
    );
  } catch (e) {
    if (isConditionFailure(e)) throw new RelayError('refs_limit_reached', 'Enough spots looked for today');
    throw e;
  }
  const all = Number((await ports.db.send(new GetCommand({ TableName: ports.table, Key: { PK: 'REFS', SK: day } }))).Item?.count ?? 0);
  if (all >= s.daily) {
    ports.metric('RefsLimitReached', 1);
    throw new RelayError('refs_limit_reached', 'The relay has looked for enough spots today');
  }

  const answer = await ports.findRefs(tile, spot);
  if ('error' in answer) throw new RelayError('invalid_request', answer.message ?? 'The spot is not in the tile');
  if (answer.asked) {
    await ports.db.send(
      new UpdateCommand({
        TableName: ports.table,
        Key: { PK: 'REFS', SK: day },
        UpdateExpression: 'ADD #n :one SET #ttl = :ttl',
        ExpressionAttributeNames: { '#n': 'count', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':ttl': ttl },
      }),
    );
  }
  ports.metric(answer.asked ? 'RefsAsked' : 'RefsKept', 1);
  ports.metric(answer.status === 'found' ? 'RefsFound' : 'RefsNone', 1);
  // Counts only: never the install or the spot (API-AI-RELAY R-13).
  console.log(JSON.stringify({ event: 'refs', status: answer.status, asked: answer.asked }));
  return { status: answer.status, refs: answer.refs };
}

