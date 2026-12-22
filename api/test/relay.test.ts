import type { APIGatewayProxyEvent } from 'aws-lambda';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentRequest, readRefs, readSettings } from '../src/relay/aws.js';
import { route } from '../src/relay/handler.js';
import { checkVerdict, type IntegrityPayload } from '../src/relay/integrity.js';
import { AGENT_TOOLS } from '@yorisoi-console/protocol/agent-tools';
import { REFS_DEFAULTS, resetsAt, type AgentCall, type AgentReply, type ModelChoice, type ModelReply, type RefsAnswer, type RelayPorts, type Settings } from '../src/relay/relay.js';
import { freshTable, startDynamoLocal } from './dynamo-local.js';
import type { PurchaseCheck } from '../src/relay/play-billing.js';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';

const PKG = 'io.github.duwenji.yorisoi.sanpoguide';
const INSTALL = '0b6f3c1e-8a2d-4f0b-9a57-3c2e1d4b5a69';
const HAIKU_45: ModelChoice = { id: 'haiku-4-5', profile: 'jp.anthropic.claude-haiku-4-5-20251001-v1:0', price: { inputPerMTok: 1.1, outputPerMTok: 5.5 } };
const DEEPSEEK: ModelChoice = { id: 'deepseek-v3-2', profile: 'deepseek.v3.2', price: { inputPerMTok: 0.74, outputPerMTok: 2.22 } };
const QWEN: ModelChoice = { id: 'qwen3-235b', profile: 'qwen.qwen3-235b-a22b-2507-v1:0', price: { inputPerMTok: 0.27, outputPerMTok: 1.06 } };
const KIMI: ModelChoice = { id: 'kimi-k2-5', profile: 'moonshotai.kimi-k2.5', price: { inputPerMTok: 0.72, outputPerMTok: 3.6 } };

let local: Awaited<ReturnType<typeof startDynamoLocal>>;
let ports: RelayPorts;
let now: Date;
let reply: ModelReply | Error;
let calls: { model: string; system: string; user: string; maxTokens: number }[];
let agentReply: AgentReply | Error;
let agentCalls: { model: string; call: AgentCall; maxTokens: number }[];
let metrics: Record<string, number>;
let integrity: ((token: string) => string | undefined) | undefined;
let settings: Settings;
let counter: number;
let purchase: ((token: string) => PurchaseCheck | undefined) | undefined;
let checks: { pkg: string; t: string }[];
let acks: { pkg: string; id: string; t: string }[];

beforeAll(async () => {
  local = await startDynamoLocal();
}, 120_000);
afterAll(() => local?.stop());

beforeEach(async () => {
  const fresh = await freshTable(local.endpoint);
  now = new Date('2026-10-19T03:00:00.000Z'); // 12:00 in Japan
  reply = { text: 'こんにちは', stop: 'end', inputTokens: 2000, outputTokens: 300 };
  calls = [];
  metrics = {};
  integrity = undefined;
  settings = { dailyLimit: 3, plusLimit: 6, monthlyBudgetUsd: 5, model: DEEPSEEK, agentModel: QWEN, hintsModel: KIMI, reviewModel: HAIKU_45, reviewMaxRounds: 0 };
  agentReply = { toolUses: [{ id: 't1', name: 'read_page', input: { ids: ['P1'] } }], stop: 'end', inputTokens: 1500, outputTokens: 80 };
  agentCalls = [];
  counter = 0;
  purchase = undefined;
  checks = [];
  acks = [];
  ports = {
    db: fresh.db,
    table: fresh.table,
    now: () => now,
    random: () => `r${++counter}`,
    installKey: 'test-key',
    packages: [PKG],
    settings: async () => settings,
    get verifyIntegrity() {
      return integrity ? async (token: string) => integrity!(token) : undefined;
    },
    generate: async (model, system, user, maxTokens) => {
      calls.push({ model: model.profile, system, user, maxTokens });
      if (reply instanceof Error) throw reply;
      return reply;
    },
    converse: async (model, c, maxTokens) => {
      agentCalls.push({ model: model.profile, call: c, maxTokens });
      if (agentReply instanceof Error) throw agentReply;
      return agentReply;
    },
    tools: AGENT_TOOLS,
    metric: (name, value) => {
      metrics[name] = (metrics[name] ?? 0) + value;
    },
    get purchases() {
      return purchase === undefined ? undefined : { check: async (pkg: string, t: string) => { checks.push({ pkg, t }); return purchase!(t); }, acknowledge: async (pkg: string, id: string, t: string) => void acks.push({ pkg, id, t }) };
    },
    plusProducts: ['plus'],
    acceptTestPurchases: true,
  };
});

function event(method: string, resource: string, body?: unknown, token?: string): APIGatewayProxyEvent {
  return {
    httpMethod: method,
    resource,
    path: resource,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: body === undefined ? null : JSON.stringify(body),
  } as unknown as APIGatewayProxyEvent;
}

async function call(method: string, resource: string, body?: unknown, token?: string) {
  const res = await route(event(method, resource, body, token), ports);
  return { status: res.statusCode, type: res.headers?.['content-type'], body: JSON.parse(res.body) };
}

async function open(installId = INSTALL) {
  const { body: c } = await call('POST', '/v1/session/challenge');
  const res = await call('POST', '/v1/session', { installId, nonce: c.nonce, integrityToken: 'it', app: { package: PKG, versionCode: 4 } });
  return res;
}

async function token() {
  const res = await open();
  expect(res.status).toBe(200);
  return res.body.token as string;
}

const narrate = (t: string, over: object = {}) => call('POST', '/v1/generate', { kind: 'guide', system: 's', user: 'u', ...over }, t);

describe('sessions', () => {
  it('gives a token for 24 hours and today’s quota', async () => {
    const res = await open();
    expect(res.status).toBe(200);
    expect(res.body.expiresAt).toBe('2026-10-20T03:00:00.000Z');
    expect(res.body.quota).toEqual({ limit: 3, remaining: 3, resetsAt: '2026-10-19T15:00:00.000Z', plan: 'free' });
  });

  it('takes a nonce once and only within 5 minutes (V-02)', async () => {
    const { body: c } = await call('POST', '/v1/session/challenge');
    const body = { installId: INSTALL, nonce: c.nonce, app: { package: PKG, versionCode: 4 } };
    expect((await call('POST', '/v1/session', body)).status).toBe(200);
    expect((await call('POST', '/v1/session', body)).body.code).toBe('nonce_invalid');

    const { body: late } = await call('POST', '/v1/session/challenge');
    now = new Date(now.getTime() + 301_000);
    expect((await call('POST', '/v1/session', { ...body, nonce: late.nonce })).body.code).toBe('nonce_invalid');
  });

  it('refuses a failing or missing Integrity verdict when it checks (V-01)', async () => {
    integrity = (t) => (t === 'good' ? undefined : 'device');
    const { body: c1 } = await call('POST', '/v1/session/challenge');
    const bad = await call('POST', '/v1/session', { installId: INSTALL, nonce: c1.nonce, integrityToken: 'bad', app: { package: PKG, versionCode: 4 } });
    expect(bad.status).toBe(403);
    expect(bad.body.code).toBe('integrity_failed');
    expect(metrics.IntegrityFailed).toBe(1);

    const { body: c2 } = await call('POST', '/v1/session/challenge');
    const missing = await call('POST', '/v1/session', { installId: INSTALL, nonce: c2.nonce, app: { package: PKG, versionCode: 4 } });
    expect(missing.body.code).toBe('integrity_failed');

    const { body: c3 } = await call('POST', '/v1/session/challenge');
    const good = await call('POST', '/v1/session', { installId: INSTALL, nonce: c3.nonce, integrityToken: 'good', app: { package: PKG, versionCode: 4 } });
    expect(good.status).toBe(200);
  });

  it('refuses other apps and malformed ids', async () => {
    const { body: c } = await call('POST', '/v1/session/challenge');
    expect((await call('POST', '/v1/session', { installId: INSTALL, nonce: c.nonce, app: { package: 'com.example', versionCode: 1 } })).body.code).toBe('integrity_failed');
    expect((await call('POST', '/v1/session', { installId: 'abc', nonce: c.nonce, app: { package: PKG, versionCode: 1 } })).body.code).toBe('invalid_request');
  });

  it('opens at most 5 sessions a day per install', async () => {
    for (let i = 0; i < 5; i++) expect((await open()).status).toBe(200);
    const sixth = await open();
    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe('too_many_requests');
  });

  it('refuses an expired or unknown token (V-06)', async () => {
    const t = await token();
    expect((await call('GET', '/v1/quota', undefined, t)).status).toBe(200);
    expect((await call('GET', '/v1/quota', undefined, 'nope')).body.code).toBe('token_invalid');
    now = new Date(now.getTime() + 24 * 3600 * 1000);
    const res = await call('GET', '/v1/quota', undefined, t);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_invalid');
  });
});

describe('generating', () => {
  it('passes the prompt through and counts the call', async () => {
    const t = await token();
    const res = await narrate(t, { system: '固定の指示', user: 'スポット' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ text: 'こんにちは', quota: { limit: 3, remaining: 2, resetsAt: '2026-10-19T15:00:00.000Z', plan: 'free' }, usage: { inputTokens: 2000, outputTokens: 300 } });
    expect(calls).toEqual([{ model: 'deepseek.v3.2', system: '固定の指示', user: 'スポット', maxTokens: 2048 }]);
  });

  it('stops at the limit and starts again after midnight in Japan (V-03, V-04)', async () => {
    const t = await token();
    for (let i = 0; i < 3; i++) expect((await narrate(t)).status).toBe(200);
    const over = await narrate(t);
    expect(over.status).toBe(429);
    expect(over.type).toBe('application/problem+json');
    expect(over.body).toMatchObject({ code: 'daily_limit_reached', quota: { limit: 3, remaining: 0, resetsAt: '2026-10-19T15:00:00.000Z' } });
    expect(calls).toHaveLength(3);

    now = new Date('2026-10-19T15:00:00.000Z');
    expect((await narrate(t)).body.quota.remaining).toBe(2);
  });

  it('follows a changed limit the same day (R-14)', async () => {
    const t = await token();
    await narrate(t);
    await narrate(t);
    settings = { ...settings, dailyLimit: 5 };
    expect((await call('GET', '/v1/quota', undefined, t)).body.remaining).toBe(3);
    settings = { ...settings, dailyLimit: 1 };
    expect((await call('GET', '/v1/quota', undefined, t)).body.remaining).toBe(0);
    expect((await narrate(t)).body.code).toBe('daily_limit_reached');
  });

  it('does not count what it refuses or what the service fails, but counts refusals and cut-offs (V-05)', async () => {
    const t = await token();
    const long = await narrate(t, { user: 'あ'.repeat(6001) });
    expect(long.status).toBe(413);
    expect(long.body.code).toBe('input_too_long');

    reply = Object.assign(new Error('throttled'), { status: 429 });
    const failed = await narrate(t);
    expect(failed.status).toBe(502);
    expect(failed.body.code).toBe('upstream_error');
    expect((await call('GET', '/v1/quota', undefined, t)).body.remaining).toBe(3);

    reply = { text: '', stop: 'refusal', inputTokens: 100, outputTokens: 0 };
    expect((await narrate(t)).body).toMatchObject({ code: 'model_refused', quota: { remaining: 2 } });
    reply = { text: '…', stop: 'max_tokens', inputTokens: 100, outputTokens: 1024 };
    expect((await narrate(t)).body).toMatchObject({ code: 'incomplete_output', quota: { remaining: 1 } });
  });

  it('pauses when the month’s spend reaches the budget (V-07)', async () => {
    settings = { ...settings, dailyLimit: 100, monthlyBudgetUsd: 0.005, model: DEEPSEEK };
    const t = await token();
    // 2,000 × 0.74 + 300 × 2.22 = 2,146 micro-USD a call: the third call passes the budget.
    expect((await narrate(t)).status).toBe(200);
    expect((await narrate(t)).status).toBe(200);
    expect((await narrate(t)).status).toBe(200);
    const paused = await narrate(t);
    expect(paused.status).toBe(503);
    expect(paused.body.code).toBe('relay_paused');
    expect(metrics.RelayPaused).toBe(1);
    expect(metrics.SpendRatio).toBeGreaterThan(1);
  });

  it('calls the model the operator chose and counts its price (R-5)', async () => {
    settings = { ...settings, dailyLimit: 100, monthlyBudgetUsd: 0.01, model: HAIKU_45 };
    const t = await token();
    // 2,000 × 1.1 + 300 × 5.5 = 3,850 micro-USD a call: the budget of 10,000 lasts three calls.
    for (let i = 0; i < 3; i++) expect((await narrate(t)).status).toBe(200);
    expect((await narrate(t)).body.code).toBe('relay_paused');
    expect(calls.map((c) => c.model)).toEqual(Array(3).fill('jp.anthropic.claude-haiku-4-5-20251001-v1:0'));
  });

  it('keeps no prompt, reply or install id in the table (V-08)', async () => {
    const t = await token();
    await narrate(t, { system: 'SYSTEM-SECRET', user: 'USER-SECRET' });
    const { ScanCommand } = await import('@aws-sdk/lib-dynamodb');
    const items = JSON.stringify((await ports.db.send(new ScanCommand({ TableName: ports.table }))).Items);
    for (const secret of ['SYSTEM-SECRET', 'USER-SECRET', 'こんにちは', INSTALL, t]) expect(items).not.toContain(secret);
  });

  it('checks the kind and the body', async () => {
    const t = await token();
    expect((await narrate(t, { kind: 'other' })).body.code).toBe('invalid_request');
    const res = await route({ ...event('POST', '/v1/generate', undefined, t), body: '{' }, ports);
    expect(JSON.parse(res.body).code).toBe('invalid_request');
  });
});

describe('settings (R-5, R-14, V-12)', () => {
  const defaults = { monthlyBudgetUsd: 5, models: [DEEPSEEK, HAIKU_45, QWEN, KIMI], model: 'deepseek-v3-2', agentModel: 'qwen3-235b', hintsModel: 'kimi-k2-5', reviewModel: 'haiku-4-5', reviewMaxRounds: 3 };
  let seen: Record<string, number>;
  const metric = (name: string, value: number) => (seen[name] = value);
  beforeEach(() => (seen = {}));

  it('uses たっぷりプラン’s limit from 5 to 300, and 200 when unset or bad (R-2, R-14)', () => {
    expect(readSettings({ dailyLimit: '30', plusLimit: '250', monthlyBudgetUsd: '5', model: 'deepseek-v3-2' }, defaults, metric).plusLimit).toBe(250);
    expect(seen.InvalidSetting).toBe(0);
    expect(readSettings({ dailyLimit: '30', monthlyBudgetUsd: '5', model: 'deepseek-v3-2' }, defaults, metric).plusLimit).toBe(200);
    expect(seen.InvalidSetting).toBe(0);
    expect(readSettings({ dailyLimit: '30', plusLimit: '301', monthlyBudgetUsd: '5', model: 'deepseek-v3-2' }, defaults, metric).plusLimit).toBe(200);
    expect(seen.InvalidSetting).toBe(1);
  });

  it('uses 5 to 300 as set, and 30 with a report otherwise', () => {
    expect(readSettings({ dailyLimit: '50', monthlyBudgetUsd: '20', model: 'deepseek-v3-2' }, defaults, metric)).toEqual({ dailyLimit: 50, plusLimit: 200, monthlyBudgetUsd: 20, model: DEEPSEEK, agentModel: QWEN, hintsModel: KIMI, reviewModel: HAIKU_45, reviewMaxRounds: 3, refs: REFS_DEFAULTS });
    expect(seen.InvalidSetting).toBe(0);
    for (const bad of ['4', '301', '30.5', 'many', undefined]) {
      expect(readSettings({ dailyLimit: bad, monthlyBudgetUsd: '20', model: 'deepseek-v3-2' }, defaults, metric).dailyLimit).toBe(30);
      expect(seen.InvalidSetting).toBe(1);
    }
    expect(readSettings({ dailyLimit: '30', monthlyBudgetUsd: '-1', model: 'deepseek-v3-2' }, defaults, metric).monthlyBudgetUsd).toBe(5);
  });

  it('switches only to a listed model, and keeps the default with a report otherwise', () => {
    expect(readSettings({ dailyLimit: '30', monthlyBudgetUsd: '5', model: 'haiku-4-5' }, defaults, metric).model).toBe(HAIKU_45);
    for (const bad of ['nova-2-lite', 'haiku-5-5', 'deepseek.v3.2', '', undefined]) {
      expect(readSettings({ dailyLimit: '30', monthlyBudgetUsd: '5', model: bad }, defaults, metric).model).toBe(DEEPSEEK);
      expect(seen.InvalidSetting).toBe(1);
    }
  });
});

describe('models per use (platform AGENT A-16)', () => {
  const defaults = { monthlyBudgetUsd: 5, models: [DEEPSEEK, HAIKU_45, QWEN, KIMI], model: 'deepseek-v3-2', agentModel: 'qwen3-235b', hintsModel: 'kimi-k2-5', reviewModel: 'haiku-4-5', reviewMaxRounds: 3 };
  let seen: Record<string, number>;
  const metric = (name: string, value: number) => (seen[name] = value);
  beforeEach(() => (seen = {}));

  it('takes each use’s parameter, its default when unset, and reports a bad one', () => {
    const set = readSettings({ dailyLimit: '30', monthlyBudgetUsd: '5', model: 'deepseek-v3-2', agentModel: 'haiku-4-5', hintsModel: 'deepseek-v3-2' }, defaults, metric);
    expect([set.model, set.agentModel, set.hintsModel]).toEqual([DEEPSEEK, HAIKU_45, DEEPSEEK]);
    expect(seen.InvalidSetting).toBe(0);
    const unset = readSettings({ dailyLimit: '30', monthlyBudgetUsd: '5', model: 'deepseek-v3-2' }, defaults, metric);
    expect([unset.agentModel, unset.hintsModel]).toEqual([QWEN, KIMI]);
    expect(seen.InvalidSetting).toBe(0);
    expect(readSettings({ dailyLimit: '30', monthlyBudgetUsd: '5', model: 'deepseek-v3-2', agentModel: 'gpt-5' }, defaults, metric).agentModel).toBe(QWEN);
    expect(seen.InvalidSetting).toBe(1);
  });
});

describe('reviews and rewrites (platform TALK-QUALITY C-9・C-10・C-12)', () => {
  beforeEach(() => {
    settings = { ...settings, dailyLimit: 5, reviewMaxRounds: 2 };
  });

  const review = (t: string, over: object = {}) => call('POST', '/v1/generate', { kind: 'review', system: '確かめる', user: '話', ...over }, t);

  it('tells the most rewrites with the session and the quota', async () => {
    const res = await open();
    expect(res.body.review).toEqual({ maxRounds: 2 });
    expect((await call('GET', '/v1/quota', undefined, res.body.token)).body.review).toEqual({ maxRounds: 2 });
  });

  it('a narration gives a reviewId; its reviews and rewrites go uncounted up to 2n + 1, then count', async () => {
    const t = await token();
    const first = await narrate(t, { kind: 'chat' });
    expect(first.body.reviewId).toBeTruthy();
    expect(first.body.quota.remaining).toBe(4);
    const reviewOf = first.body.reviewId as string;
    // n = 2: three reviews and two rewrites, none counted.
    for (const k of ['review', 'chat', 'review', 'chat', 'review']) {
      const res = k === 'review' ? await review(t, { reviewOf }) : await narrate(t, { kind: 'chat', reviewOf });
      expect(res.status).toBe(200);
      expect(res.body.quota.remaining).toBe(4);
      expect(res.body.reviewId).toBeUndefined();
    }
    expect(metrics.UncountedCalls).toBe(5);
    // The sixth is counted.
    expect((await review(t, { reviewOf })).body.quota.remaining).toBe(3);
  });

  it('a review goes to the reviewer’s model and may carry the request and the narration', async () => {
    const t = await token();
    const { reviewId } = (await narrate(t)).body;
    const res = await review(t, { reviewOf: reviewId, user: 'あ'.repeat(12000) });
    expect(res.status).toBe(200);
    expect(calls.at(-1)?.model).toBe(HAIKU_45.profile);
    expect((await review(t, { reviewOf: reviewId, user: 'あ'.repeat(12001) })).body.code).toBe('input_too_long');
    expect((await narrate(t, { user: 'あ'.repeat(6001) })).body.code).toBe('input_too_long');
  });

  it('counts a reviewOf that is unknown, another install’s or expired', async () => {
    const t = await token();
    const { reviewId } = (await narrate(t)).body;
    expect((await review(t, { reviewOf: 'unknown' })).body.quota.remaining).toBe(3);
    const other = (await open('1b6f3c1e-8a2d-4f0b-9a57-3c2e1d4b5a69')).body.token as string;
    expect((await review(other, { reviewOf: reviewId })).body.quota.remaining).toBe(4);
    now = new Date(now.getTime() + 7 * 3600 * 1000);
    expect((await review(t, { reviewOf: reviewId })).body.quota.remaining).toBe(2);
  });

  it('gives no reviewId when reviews are off, nor for hints, and refuses reviewOf on hints', async () => {
    settings = { ...settings, reviewMaxRounds: 0 };
    const t = await token();
    expect((await narrate(t)).body.reviewId).toBeUndefined();
    settings = { ...settings, reviewMaxRounds: 2 };
    expect((await narrate(t, { kind: 'hints' })).body.reviewId).toBeUndefined();
    expect((await narrate(t, { kind: 'hints', reviewOf: 'x' })).body.code).toBe('invalid_request');
  });

  it('still pauses at the budget, and gives nothing back when the service fails', async () => {
    const t = await token();
    const { reviewId } = (await narrate(t)).body;
    reply = new Error('down');
    expect((await review(t, { reviewOf: reviewId })).body.code).toBe('upstream_error');
    reply = { text: 'ok', stop: 'end', inputTokens: 1, outputTokens: 1 };
    expect((await call('GET', '/v1/quota', undefined, t)).body.remaining).toBe(4);
  });
});

describe('the reviewer’s settings (TALK-QUALITY C-9・C-12)', () => {
  const defaults = { monthlyBudgetUsd: 5, models: [DEEPSEEK, HAIKU_45, QWEN, KIMI], model: 'deepseek-v3-2', agentModel: 'qwen3-235b', hintsModel: 'kimi-k2-5', reviewModel: 'haiku-4-5', reviewMaxRounds: 3 };
  let seen: Record<string, number>;
  const metric = (name: string, value: number) => (seen[name] = value);
  beforeEach(() => (seen = {}));

  it('takes 0 to 5 rounds, the default when unset, and reports a bad value', () => {
    const base = { dailyLimit: '30', monthlyBudgetUsd: '5', model: 'deepseek-v3-2' };
    expect(readSettings({ ...base, reviewMaxRounds: '0' }, defaults, metric).reviewMaxRounds).toBe(0);
    expect(readSettings({ ...base, reviewMaxRounds: '5' }, defaults, metric).reviewMaxRounds).toBe(5);
    expect(seen.InvalidSetting).toBe(0);
    expect(readSettings(base, defaults, metric).reviewMaxRounds).toBe(3);
    for (const bad of ['6', '-1', '2.5', 'many']) {
      expect(readSettings({ ...base, reviewMaxRounds: bad }, defaults, metric).reviewMaxRounds).toBe(3);
      expect(seen.InvalidSetting).toBe(1);
    }
  });

  it('takes a listed reviewer’s model, and Haiku 4.5 when unset or bad', () => {
    const base = { dailyLimit: '30', monthlyBudgetUsd: '5', model: 'deepseek-v3-2' };
    expect(readSettings({ ...base, reviewModel: 'qwen3-235b' }, defaults, metric).reviewModel).toBe(QWEN);
    expect(readSettings(base, defaults, metric).reviewModel).toBe(HAIKU_45);
    expect(readSettings({ ...base, reviewModel: 'gpt-5' }, defaults, metric).reviewModel).toBe(HAIKU_45);
    expect(seen.InvalidSetting).toBe(1);
  });
});

describe('hints and the preparer (platform AGENT A-45)', () => {
  async function token() {
    const { body } = await call('POST', '/v1/session/challenge');
    return (await call('POST', '/v1/session', { installId: INSTALL, nonce: body.nonce, app: { package: PKG, versionCode: 1 } })).body.token as string;
  }
  const conversation = [
    { role: 'user', text: '日付: 2026-11-22。市区町村: 福井県福井市。' },
    { role: 'assistant', toolUses: [{ id: 't1', name: 'read_page', input: { ids: ['P1'] } }] },
    { role: 'tool', results: [{ id: 't1', text: 'R5 11月下旬から越前水仙の出荷が始まる' }] },
  ];

  it('hints go to the hint maker’s model and may be longer', async () => {
    const t = await token();
    const res = await call('POST', '/v1/generate', { kind: 'hints', system: 's', user: 'あ'.repeat(12000) }, t);
    expect(res.status).toBe(200);
    expect(calls[0]!.model).toBe(KIMI.profile);
    expect((await call('POST', '/v1/generate', { kind: 'chat', system: 's', user: 'あ'.repeat(6001) }, t)).body.code).toBe('input_too_long');
    expect((await call('POST', '/v1/generate', { kind: 'hints', system: 's', user: 'あ'.repeat(12001) }, t)).body.code).toBe('input_too_long');
  });

  it('a request goes to the hint maker’s model, short, counted and never reviewed (platform REQ-REQUESTS F-13)', async () => {
    const t = await token();
    const res = await call('POST', '/v1/generate', { kind: 'request', system: 's', user: 'あ'.repeat(500) }, t);
    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ model: KIMI.profile, maxTokens: 300 });
    expect(res.body.quota.remaining).toBe(2);
    expect(res.body.reviewId).toBeUndefined();
    expect((await call('POST', '/v1/generate', { kind: 'request', system: 's', user: 'あ'.repeat(501) }, t)).body.code).toBe('input_too_long');
    expect((await call('POST', '/v1/generate', { kind: 'request', system: 's', user: 'x', reviewOf: 'r' }, t)).body.code).toBe('invalid_request');
  });

  it('a turn goes to the preparer’s model with the relay’s own definitions, and only tools come back', async () => {
    const t = await token();
    agentReply = { toolUses: [{ id: 'u1', name: 'read_page', input: { ids: ['P1'] } }, { id: 'u2', name: 'web_search', input: {} }], stop: 'end', inputTokens: 1500, outputTokens: 80 };
    const res = await call('POST', '/v1/agent', { toolsVersion: 1, tools: ['read_page', 'submit_threads'], mustUse: false, system: 's', messages: conversation }, t);
    expect(res.status).toBe(200);
    expect(res.body.toolUses).toEqual([{ id: 'u1', name: 'read_page', input: { ids: ['P1'] } }]);
    expect(res.body.text).toBeUndefined();
    expect(res.body.quota.remaining).toBe(2);
    const sent = agentCalls[0]!;
    expect(sent.model).toBe(QWEN.profile);
    expect(sent.maxTokens).toBe(2048);
    expect(sent.call.tools.map((d) => d.name)).toEqual(['read_page', 'submit_threads']);
    expect(sent.call.tools[0]).toEqual(AGENT_TOOLS[1]!.find((d) => d.name === 'read_page'));
  });

  it('refuses an unknown version, a tool not in it, a bad conversation, and a long one', async () => {
    const t = await token();
    const body = { toolsVersion: 1, tools: ['submit_threads'], mustUse: true, system: 's', messages: conversation };
    expect((await call('POST', '/v1/agent', { ...body, toolsVersion: 9 }, t)).body.code).toBe('invalid_request');
    expect((await call('POST', '/v1/agent', { ...body, tools: ['web_search'] }, t)).body.code).toBe('invalid_request');
    expect((await call('POST', '/v1/agent', { ...body, tools: ['submit_threads', 'submit_threads'] }, t)).body.code).toBe('invalid_request');
    expect((await call('POST', '/v1/agent', { ...body, messages: [{ role: 'assistant', toolUses: [] }] }, t)).body.code).toBe('invalid_request');
    expect((await call('POST', '/v1/agent', { ...body, messages: [{ role: 'user', text: 'あ'.repeat(16000) }] }, t)).body.code).toBe('input_too_long');
    expect((await call('POST', '/v1/agent', body)).body.code).toBe('token_invalid');
    expect(agentCalls).toHaveLength(0);
  });

  it('counts a turn, and gives it back when Bedrock fails', async () => {
    const t = await token();
    agentReply = new Error('throttled');
    expect((await call('POST', '/v1/agent', { toolsVersion: 1, tools: ['submit_threads'], mustUse: true, system: 's', messages: conversation }, t)).body.code).toBe('upstream_error');
    expect((await call('GET', '/v1/quota', undefined, t)).body.remaining).toBe(3);
  });

  it('builds Converse’s toolConfig: the tool by name for Claude, any for the others, only on the last turn', () => {
    const c: AgentCall = { system: 's', messages: conversation as AgentCall['messages'], tools: AGENT_TOOLS[1]!.filter((d) => d.name === 'submit_threads'), mustUse: true };
    expect(agentRequest(HAIKU_45, c, 2048).toolConfig.toolChoice).toEqual({ tool: { name: 'submit_threads' } });
    expect(agentRequest(QWEN, c, 2048).toolConfig.toolChoice).toEqual({ any: {} });
    expect(agentRequest(QWEN, { ...c, mustUse: false }, 2048).toolConfig.toolChoice).toBeUndefined();
    const m = agentRequest(QWEN, c, 2048).messages;
    expect(m[1]).toEqual({ role: 'assistant', content: [{ toolUse: { toolUseId: 't1', name: 'read_page', input: { ids: ['P1'] } } }] });
    expect(m[2]).toEqual({ role: 'user', content: [{ toolResult: { toolUseId: 't1', content: [{ text: 'R5 11月下旬から越前水仙の出荷が始まる' }] } }] });
  });
});

describe('the Integrity verdict (AR-3)', () => {
  const hash = createHash('sha256').update(`${INSTALL}.n`).digest('base64url');
  const expect_ = { packageName: PKG, requestHash: hash, now: new Date('2026-10-19T03:00:00.000Z') };
  const good: IntegrityPayload = {
    requestDetails: { requestPackageName: PKG, requestHash: hash, timestampMillis: String(expect_.now.getTime() - 10_000) },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: PKG },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY', 'MEETS_BASIC_INTEGRITY'] },
  };

  it('passes a genuine app on a genuine device', () => {
    expect(checkVerdict(good, expect_)).toBeUndefined();
  });

  it('names what fails', () => {
    expect(checkVerdict({ ...good, requestDetails: { ...good.requestDetails, requestHash: 'x' } }, expect_)).toBe('request_hash');
    expect(checkVerdict({ ...good, requestDetails: { ...good.requestDetails, timestampMillis: '0' } }, expect_)).toBe('stale');
    expect(checkVerdict({ ...good, appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION', packageName: PKG } }, expect_)).toBe('app');
    expect(checkVerdict({ ...good, deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_BASIC_INTEGRITY'] } }, expect_)).toBe('device');
    expect(checkVerdict({}, expect_)).toBe('package');
  });
});

describe('days in Japan', () => {
  it('resets at the next midnight in Japan', () => {
    expect(resetsAt(new Date('2026-10-19T14:59:59.000Z'))).toBe('2026-10-19T15:00:00.000Z');
    expect(resetsAt(new Date('2026-10-19T15:00:00.000Z'))).toBe('2026-10-20T15:00:00.000Z');
  });
});

describe('たっぷりプラン (API-AI-RELAY R-15〜R-18)', () => {
  const OTHER = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
  const active = (over: Partial<PurchaseCheck> = {}): PurchaseCheck => ({
    active: true,
    productIds: ['plus'],
    expiresAt: '2026-11-19T03:00:00.000Z',
    acknowledged: false,
    test: false,
    ...over,
  });
  const gen = (t: string) => call('POST', '/v1/generate', { kind: 'chat', system: 's', user: 'u' }, t);

  it('checks the purchase with Play, acknowledges it and counts per subscription', async () => {
    purchase = () => active();
    const t = await token();
    const res = await call('POST', '/v1/plan', { purchaseToken: 'pt-1', productId: 'plus' }, t);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ plan: { name: 'plus', expiresAt: '2026-11-19T03:00:00.000Z' }, quota: { limit: 6, remaining: 6, resetsAt: '2026-10-19T15:00:00.000Z', plan: 'plus' } });
    expect(checks).toEqual([{ pkg: PKG, t: 'pt-1' }]);
    expect(acks).toEqual([{ pkg: PKG, id: 'plus', t: 'pt-1' }]);

    expect((await gen(t)).body.quota).toMatchObject({ limit: 6, remaining: 5, plan: 'plus' });
    // Another install with the same subscription shares its calls (R-16).
    const other = (await open(OTHER)).body.token as string;
    purchase = () => active({ acknowledged: true });
    expect((await call('POST', '/v1/plan', { purchaseToken: 'pt-1', productId: 'plus' }, other)).body.quota.remaining).toBe(5);
    expect(acks).toHaveLength(1);
  });

  it('keeps only the token’s hash', async () => {
    purchase = () => active();
    const t = await token();
    await call('POST', '/v1/plan', { purchaseToken: 'secret-purchase-token', productId: 'plus' }, t);
    const all = JSON.stringify((await ports.db.send(new ScanCommand({ TableName: ports.table }))).Items);
    expect(all).toContain('"productId":"plus"');
    expect(all).not.toContain('secret-purchase-token');
    expect(metrics.PlanChecked).toBe(1);
  });

  it('stays free when the purchase isn’t active, isn’t the plan, or is a tester’s on production', async () => {
    const t = await token();
    purchase = () => active({ active: false });
    expect(await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'plus' }, t)).toMatchObject({ status: 403, body: { code: 'plan_not_active' } });
    purchase = () => active({ productIds: ['other'] });
    expect(await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'plus' }, t)).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    purchase = () => undefined;
    expect(await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'plus' }, t)).toMatchObject({ status: 400 });
    expect(await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'gold' }, t)).toMatchObject({ status: 400 });
    ports = { ...ports, acceptTestPurchases: false };
    purchase = () => active({ test: true });
    expect(await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'plus' }, t)).toMatchObject({ status: 403, body: { code: 'plan_not_active' } });
    expect((await call('GET', '/v1/quota', undefined, t)).body).toMatchObject({ limit: 3, plan: 'free' });
    expect(acks).toEqual([]);
  });

  it('answers upstream_error while the relay has no service account (R-20)', async () => {
    const t = await token();
    expect(await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'plus' }, t)).toMatchObject({ status: 502, body: { code: 'upstream_error' } });
  });

  it('holds while Google still says active with the last period’s expiry (a renewal pending)', async () => {
    // now is 03:00; the period ended at 02:59 but Google hasn't renewed it yet.
    purchase = () => active({ expiresAt: '2026-10-19T02:59:00.000Z' });
    const t = await token();
    const res = await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'plus' }, t);
    expect(res.status).toBe(200);
    expect(res.body.plan.expiresAt).toBe('2026-10-19T03:15:00.000Z');
    now = new Date('2026-10-19T03:14:00.000Z');
    expect((await call('GET', '/v1/quota', undefined, t)).body.plan).toBe('plus');
    now = new Date('2026-10-19T03:15:01.000Z');
    expect((await call('GET', '/v1/quota', undefined, t)).body.plan).toBe('free');
  });

  it('is free again after the expiry, and in a new session until the purchase is sent again (R-18)', async () => {
    purchase = () => active({ expiresAt: '2026-10-19T04:00:00.000Z' });
    const t = await token();
    await call('POST', '/v1/plan', { purchaseToken: 'pt', productId: 'plus' }, t);
    expect((await call('GET', '/v1/quota', undefined, t)).body.plan).toBe('plus');
    now = new Date('2026-10-19T04:00:01.000Z');
    expect((await call('GET', '/v1/quota', undefined, t)).body).toMatchObject({ limit: 3, plan: 'free' });
    expect((await open()).body.quota.plan).toBe('free');
  });
});

describe('spots’ articles by place (platform REQ-SPOT-REFERENCES F-29〜F-36)', () => {
  const ENTRY = { source: 'wikipedia', part: 'summary', text: '浅草寺は…', title: '浅草寺', publisher: 'Wikipedia', url: 'https://ja.wikipedia.org/wiki/x', license: 'CC-BY-SA-4.0', retrieved: '2026-10-19' };
  let asked: { tile: string; spot: string }[];
  let answer: RefsAnswer | Error;
  const look = (t: string, body: object = { tile: 'xn77h', spot: 'node/3' }) => call('POST', '/v1/refs', body, t);

  beforeEach(() => {
    asked = [];
    answer = { status: 'found', refs: [ENTRY], asked: true };
    settings = { ...settings, refs: { on: true, daily: 3, perInstall: 2 } };
    ports.findRefs = async (tile, spot) => {
      asked.push({ tile, spot });
      if (answer instanceof Error) throw answer;
      return answer;
    };
  });

  it('passes only the tile and the spot, and gives back what was found without counting a call', async () => {
    const t = await token();
    const res = await look(t);
    expect(res).toMatchObject({ status: 200, body: { status: 'found', refs: [ENTRY] } });
    expect(asked).toEqual([{ tile: 'xn77h', spot: 'node/3' }]);
    expect((await call('GET', '/v1/quota', undefined, t)).body.remaining).toBe(3);
    expect(metrics.RefsAsked).toBe(1);
  });

  it('refuses a bad tile or spot, and a spot the function doesn’t find in the tile', async () => {
    const t = await token();
    for (const body of [{ tile: 'xn77', spot: 'node/3' }, { tile: 'xn77h', spot: '../base' }, { tile: 'xn77h' }])
      expect((await look(t, body)).body.code).toBe('invalid_request');
    answer = { error: 'invalid_request', message: 'not in the tile' };
    expect((await look(t)).body.code).toBe('invalid_request');
  });

  it('is off when the operator turns it off or the relay has no function (F-36)', async () => {
    const t = await token();
    settings = { ...settings, refs: { on: false, daily: 3, perInstall: 2 } };
    expect((await look(t)).body).toEqual({ status: 'off', refs: [] });
    settings = { ...settings, refs: undefined };
    expect((await look(t)).body).toEqual({ status: 'off', refs: [] });
    expect(asked).toEqual([]);
  });

  it('looks for so many spots an install a day, and so many in all when Wikipedia is asked (F-35)', async () => {
    const t = await token();
    expect((await look(t)).status).toBe(200);
    expect((await look(t)).status).toBe(200);
    const third = await look(t);
    expect(third).toMatchObject({ status: 429, body: { code: 'refs_limit_reached' } });
    expect(asked).toHaveLength(2);
    now = new Date('2026-10-19T15:00:00.000Z'); // the next day in Japan
    expect((await look(t)).status).toBe(200);
    const other = (await open('1c7e4d2f-9b3e-4a1c-8b68-4d3f2e5c6b70')).body.token as string;
    expect((await look(other)).status).toBe(200);
    expect((await look(other)).status).toBe(200);
    // Three asked today in all: a third install's first is refused.
    const third_ = (await open('2d8f5e3a-ac4f-4b2d-9c79-5e4a3f6d7c81')).body.token as string;
    expect((await look(third_)).body.code).toBe('refs_limit_reached');
    expect(metrics.RefsLimitReached).toBe(1);
  });

  it('counts in all only the spots Wikipedia was asked for', async () => {
    answer = { status: 'none', refs: [], asked: false };
    const a = await token();
    const b = (await open('1c7e4d2f-9b3e-4a1c-8b68-4d3f2e5c6b70')).body.token as string;
    const c = (await open('2d8f5e3a-ac4f-4b2d-9c79-5e4a3f6d7c81')).body.token as string;
    for (const t of [a, a, b, b, c]) expect((await look(t)).body).toEqual({ status: 'none', refs: [] });
    expect(metrics.RefsKept).toBe(5);
  });

  it('answers upstream_error when the function fails', async () => {
    const t = await token();
    answer = new Error('Wikipedia is down');
    expect((await look(t)).body.code).toBe('upstream_error');
  });

  it('reads the operator’s switch, off when unset or bad', () => {
    expect(readRefs(undefined)).toEqual(REFS_DEFAULTS);
    expect(readRefs('{"on":true,"daily":500,"perInstall":50}')).toEqual({ on: true, daily: 500, perInstall: 50 });
    for (const bad of ['on', '{"on":"yes","daily":1,"perInstall":1}', '{"on":true,"daily":-1,"perInstall":1}', '{"on":true,"daily":1}'])
      expect(readRefs(bad)).toBeUndefined();
  });
});
