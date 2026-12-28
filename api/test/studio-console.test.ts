import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { b64url, generateEd25519, signEd25519, utf8 } from '@yorisoi-console/protocol';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APPS, type Deps, type Notice } from '../src/console/deps.js';
import type { Caller } from '../src/console/http.js';
import { route } from '../src/console/router.js';
import { CursorCodec } from '../src/console/util.js';
import { goLive, startCheck, type StudioPorts } from '../src/local/studio.js';
import { freshTable, startDynamoLocal } from './dynamo-local.js';
import { memoryDrafts } from './drafts-fake.js';

// DES-013 K-14〜K-17: the provider's approval and studios in the console, with the check run in
// process as the studio stack would.

const alice: Caller = { sub: 'sub-alice', roles: ['publisher'] };
const bob: Caller = { sub: 'sub-bob', roles: ['publisher'] };
const operator: Caller = { sub: 'op-1', roles: ['operator'] };
const CHECKS = { identity: true, name: true, content: true, history: true };

let local: Awaited<ReturnType<typeof startDynamoLocal>>;
let deps: Deps;
let check: StudioPorts;
let clock: number;
let notices: Notice[];
let invoked: unknown[];
let studioTable: string;

beforeAll(async () => {
  local = await startDynamoLocal();
}, 120_000);
afterAll(() => local?.stop());

beforeEach(async () => {
  const { db, table } = await freshTable(local.endpoint);
  const localTable = await freshTable(local.endpoint);
  const relay = await freshTable(local.endpoint);
  studioTable = localTable.table;
  clock = Date.parse('2026-10-31T03:00:00.000Z');
  notices = [];
  invoked = [];
  check = {
    db,
    table: localTable.table,
    relayTable: relay.table,
    now: () => new Date(clock),
    settings: async () => ({ termsVersion: 1, termsUrl: '', termsUpdatedAt: '', paused: false, monthlyBudgetUsd: 5, model: { id: 'm', profile: 'm', price: { inputPerMTok: 1, outputPerMTok: 1 } } }),
    check: async (_m, _s, user) => ({ text: user.includes('投資') ? '{"ok": false, "items": ["2.2.5"]}' : '{"ok": true}', inputTokens: 10, outputTokens: 2 }),
    intake: { head: async () => undefined, read: async () => new Uint8Array(), copy: async () => {}, text: async () => undefined },
    serveAudio: async () => {},
    transcribe: async () => {},
    jobPrefix: 'studio-dev-',
    metric: () => {},
  };
  deps = {
    db,
    table,
    now: () => new Date((clock += 1)),
    cursors: new CursorCodec(randomBytes(32)),
    rootPublicKey: '',
    kmsPublicKey: async () => ({ keySpec: undefined, publicKey: new Uint8Array() }),
    requestPublish: async () => {},
    presignUpload: async (key) => ({ url: 'https://intake.example/', fields: { key } }),
    archiveUpload: async () => {},
    deleteUser: async () => {},
    publishTrial: async () => '',
    packageUrl: () => '',
    signDocument: async () => ({ payload: '', keyId: 'k', sig: '' }),
    readUpload: async () => new Uint8Array(),
    presignDownload: async () => '',
    readRecord: async () => undefined,
    writeRecord: async () => {},
    publishApproved: async () => ({ packageUrl: '', iconUrl: '' }),
    notify: async (n) => void notices.push(n),
    publishCollection: async () => '',
    drafts: memoryDrafts(),
    apps: { sanpoguide: { ...DEFAULT_APPS.sanpoguide! } },
    local: {
      table: localTable.table,
      presignAudio: async (key, maxBytes) => ({ url: 'https://studio-intake.example/', fields: { key, max: String(maxBytes) } }),
      invokeCheck: async (event) => {
        invoked.push(event);
        if ('check' in event) await startCheck(check, event.check);
        else await goLive(check, event.publish, 'appealed');
      },
    },
  };
});

async function call(caller: Caller, method: string, path: string, options: { body?: unknown; ifMatch?: number } = {}) {
  const res = await route(deps, {
    method, path, query: {}, body: options.body, caller, requestId: 'req',
    headers: options.ifMatch !== undefined ? { 'if-match': `"${options.ifMatch}"` } : {},
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

/** An active account with a key. */
async function account(caller: Caller, name: string) {
  await call(caller, 'POST', '/api/publisher', { body: { displayName: name, contact: `${caller.sub}@example.com` } });
  const key = generateEd25519();
  const challenge = await call(caller, 'POST', '/api/publisher/keys/challenge');
  await call(caller, 'POST', '/api/publisher/keys', {
    body: { nonce: challenge.body.nonce, publicKey: b64url.encode(key.publicKey), signature: b64url.encode(signEd25519(key.privateKey, utf8.encode(challenge.body.message))) },
  });
  return (await call(caller, 'GET', '/api/publisher')).body.publisherId as string;
}

/** An active account with a key and the producer role (REQ-STUDIO D-14). */
async function producer(caller: Caller, name: string) {
  const publisherId = await account(caller, name);
  const { body } = await call(caller, 'GET', '/api/publisher');
  await call(caller, 'POST', '/api/publisher/roles/producer', { ifMatch: body.rev });
  return publisherId;
}

const APPLICATION = { displayName: '谷中銀座商店会', description: '台東区の商店会。公式サイトの連絡先から運営にメールします', plans: '週末の催しを商店街の周りで、月に 2〜3 件', agreedVersion: 2 };
const STUDIO = { category: 'event', text: '今日 15 時から、夕やけだんだんで豆まきをします', cells: ['xn77h2', 'xn77h3'], startsAt: '2026-10-31T00:00:00.000Z', endsAt: '2026-11-02T00:00:00.000Z', hours: { from: '10:00', to: '18:00' } };

/** Alice applied and the operator approved her. */
async function approved() {
  const publisherId = await producer(alice, '谷中銀座商店会');
  await call(alice, 'POST', '/api/studio/application', { body: APPLICATION });
  const { body } = await call(operator, 'GET', `/api/admin/publishers/${publisherId}/studio`);
  await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/approve`, { ifMatch: body.rev, body: { checks: CHECKS } });
  return publisherId;
}

const cellCopy = async (cell: string, id: string) => (await deps.db.send(new GetCommand({ TableName: studioTable, Key: { PK: `CELL#${cell}`, SK: `P#${id}` } }))).Item;

describe('the provider’s approval', () => {
  it('is applied for only by a producer (REQ-STUDIO D-14)', async () => {
    await account(alice, '谷中銀座商店会');
    expect((await call(alice, 'POST', '/api/studio/application', { body: APPLICATION })).body.code).toBe('role_required');
  });

  it('is applied for, queued, and approved only with the four checks (スタジオの決まり 1.3・1.4)', async () => {
    const publisherId = await producer(alice, '谷中銀座商店会');
    expect((await call(alice, 'GET', '/api/studio')).body).toEqual({ publisherId, status: 'none', rev: 0 });
    expect((await call(alice, 'POST', '/api/studio/application', { body: { ...APPLICATION, agreedVersion: 0 } })).body.code).toBe('invalid_request');
    const applied = await call(alice, 'POST', '/api/studio/application', { body: APPLICATION });
    expect(applied.body).toMatchObject({ status: 'requested', displayName: '谷中銀座商店会', rev: 1 });
    expect((await call(alice, 'POST', '/api/studio/application', { body: APPLICATION })).body.code).toBe('invalid_state');

    const queue = await call(operator, 'GET', '/api/admin/studio/applications');
    expect(queue.body.items.map((i: { publisherId: string }) => i.publisherId)).toEqual([publisherId]);
    expect((await call(alice, 'GET', '/api/admin/studio/applications')).body.code).toBe('forbidden');

    const half = await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/approve`, { ifMatch: 1, body: { checks: { ...CHECKS, history: false } } });
    expect(half.body.code).toBe('invalid_request');
    const ok = await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/approve`, { ifMatch: 1, body: { checks: CHECKS } });
    expect(ok.body).toMatchObject({ status: 'approved', checks: CHECKS, rev: 2 });
    expect((await call(operator, 'GET', '/api/admin/studio/applications')).body.items).toEqual([]);
    expect(notices.map((n) => n.event)).toEqual(['studio.approved']);
  });

  it('can be declined with a reason and applied for again', async () => {
    const publisherId = await producer(alice, 'x');
    await call(alice, 'POST', '/api/studio/application', { body: APPLICATION });
    expect((await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/decline`, { ifMatch: 1, body: {} })).body.code).toBe('invalid_request');
    const declined = await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/decline`, { ifMatch: 1, body: { reason: '1.3.1 本人確認ができませんでした' } });
    expect(declined.body).toMatchObject({ status: 'declined', reason: '1.3.1 本人確認ができませんでした' });
    expect((await call(alice, 'POST', '/api/studio/application', { body: APPLICATION })).body.status).toBe('requested');
  });
});

describe('changing the name (スタジオの決まり 1.4、DES-013 K-21)', () => {
  const RENAME = { ...APPLICATION, displayName: '谷中銀座商店街振興組合', description: '組合になりました' };
  const admin = (publisherId: string) => `/api/admin/publishers/${publisherId}/studio`;
  const queued = async () => (await call(operator, 'GET', '/api/admin/studio/applications')).body.items;

  it('waits for the operator while studios go on under the name in use, then applies to new ones', async () => {
    const publisherId = await approved();
    const before = (await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.studio.studioId as string;
    expect((await call(alice, 'POST', '/api/studio/application', { body: APPLICATION })).body.code).toBe('invalid_request');
    const applied = await call(alice, 'POST', '/api/studio/application', { body: RENAME });
    expect(applied.body).toMatchObject({ status: 'approved', displayName: '谷中銀座商店会', pending: { displayName: '谷中銀座商店街振興組合' }, rev: 3 });
    expect((await call(alice, 'POST', '/api/studio/application', { body: { ...RENAME, displayName: '別の名前' } })).body.code).toBe('invalid_state');
    expect((await queued()).map((i: { publisherId: string }) => i.publisherId)).toEqual([publisherId]);
    expect((await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.studio.providerName).toBe('谷中銀座商店会');

    expect((await call(operator, 'POST', `${admin(publisherId)}/approve`, { ifMatch: 3, body: { checks: { ...CHECKS, name: false } } })).body.code).toBe('invalid_request');
    const renamed = await call(operator, 'POST', `${admin(publisherId)}/approve`, { ifMatch: 3, body: { checks: CHECKS } });
    expect(renamed.body).toMatchObject({ status: 'approved', displayName: '谷中銀座商店街振興組合', description: '組合になりました', rev: 4 });
    expect(renamed.body.pending).toBeUndefined();
    expect(await queued()).toEqual([]);
    expect(notices.at(-1)).toMatchObject({ event: 'studio.renamed', publisherId });
    expect((await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.studio.providerName).toBe('谷中銀座商店街振興組合');
    expect((await cellCopy('xn77h2', before))?.providerName).toBe('谷中銀座商店会');
    // Nothing waits any more.
    expect((await call(operator, 'POST', `${admin(publisherId)}/approve`, { ifMatch: 4, body: { checks: CHECKS } })).body.code).toBe('invalid_state');
  });

  it('declined, leaves the approval as it was, with the reason until the next try', async () => {
    const publisherId = await approved();
    await call(alice, 'POST', '/api/studio/application', { body: RENAME });
    const declined = await call(operator, 'POST', `${admin(publisherId)}/decline`, { ifMatch: 3, body: { reason: '1.3.2 紛らわしい' } });
    expect(declined.body).toMatchObject({ status: 'approved', displayName: '谷中銀座商店会', reason: '1.3.2 紛らわしい' });
    expect(declined.body.pending).toBeUndefined();
    expect(await queued()).toEqual([]);
    expect(notices.at(-1)).toMatchObject({ event: 'studio.rename_declined', message: '1.3.2 紛らわしい' });
    expect((await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).status).toBe(201);
    expect((await call(alice, 'POST', '/api/studio/application', { body: RENAME })).body.reason).toBeUndefined();
  });

  it('is dropped when the approval is suspended, and can be asked for once that has run out', async () => {
    const publisherId = await approved();
    await call(alice, 'POST', '/api/studio/application', { body: RENAME });
    const suspended = await call(operator, 'POST', `${admin(publisherId)}/suspend`, { ifMatch: 3, body: { reason: 'r', until: '2026-12-01T03:00:00.000Z' } });
    expect(suspended.body.pending).toBeUndefined();
    expect(await queued()).toEqual([]);
    expect((await call(alice, 'POST', '/api/studio/application', { body: RENAME })).body.code).toBe('invalid_state');
    clock = Date.parse('2026-12-02T00:00:00.000Z');
    const applied = await call(alice, 'POST', '/api/studio/application', { body: RENAME });
    expect(applied.body).toMatchObject({ status: 'approved', pending: { displayName: '谷中銀座商店街振興組合' } });
    const renamed = await call(operator, 'POST', `${admin(publisherId)}/approve`, { ifMatch: applied.body.rev, body: { checks: CHECKS } });
    expect(renamed.body).toMatchObject({ status: 'approved', displayName: '谷中銀座商店街振興組合' });
    expect(renamed.body.suspendedUntil).toBeUndefined();
  });
});

describe('studios', () => {
  it('need the approval', async () => {
    await account(alice, 'x');
    expect((await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.code).toBe('studio_not_approved');
  });

  it('go up at once when the check passes, in each cell, and can be stopped (F-18〜F-20)', async () => {
    await approved();
    const created = await call(alice, 'POST', '/api/studio/studios', { body: STUDIO });
    expect(created.status).toBe(201);
    const id = created.body.studio.studioId as string;
    expect(created.body.studio).toMatchObject({ providerName: '谷中銀座商店会', state: 'checking' });
    expect(created.body.upload).toBeUndefined();
    expect(invoked).toEqual([{ check: id }]);

    const [listed] = (await call(alice, 'GET', '/api/studio/studios')).body.items;
    expect(listed).toMatchObject({ studioId: id, state: 'live', hours: { from: '10:00', to: '18:00' } });
    expect(await cellCopy('xn77h3', id)).toBeDefined();

    expect((await call(bob, 'POST', `/api/studio/studios/${id}/stop`, { ifMatch: listed.rev })).status).toBe(404);
    const stopped = await call(alice, 'POST', `/api/studio/studios/${id}/stop`, { ifMatch: listed.rev });
    expect(stopped.body.state).toBe('stopped');
    expect(await cellCopy('xn77h2', id)).toBeUndefined();
  });

  it('with audio wait for the upload, then start the check', async () => {
    await approved();
    const created = await call(alice, 'POST', '/api/studio/studios', { body: { ...STUDIO, audio: { bytes: 200_000 } } });
    const id = created.body.studio.studioId as string;
    expect(created.body).toMatchObject({ studio: { state: 'uploading' }, upload: { fields: { key: `uploads/${id}.m4a` }, maxBytes: 524288 } });
    expect(invoked).toEqual([]);
    const submitted = await call(alice, 'POST', `/api/studio/studios/${id}/submit`, { ifMatch: 1 });
    expect(invoked).toEqual([{ check: id }]);
    // Nothing reached the (fake) intake: the check returns it.
    expect(submitted.body).toMatchObject({ state: 'returned', check: { items: ['audio_missing'] } });
  });

  it('come back when the check flags them; an appeal goes to the operator, who can put it up or not', async () => {
    const publisherId = await approved();
    const flagged = await call(alice, 'POST', '/api/studio/studios', { body: { ...STUDIO, text: '投資の勉強会を開きます' } });
    const id = flagged.body.studio.studioId as string;
    let p = (await call(alice, 'GET', '/api/studio/studios')).body.items[0];
    expect(p).toMatchObject({ state: 'returned', check: { items: ['2.2.5'] } });

    expect((await call(alice, 'POST', `/api/studio/studios/${id}/appeal`, { ifMatch: p.rev, body: {} })).body.code).toBe('invalid_request');
    const appealed = await call(alice, 'POST', `/api/studio/studios/${id}/appeal`, { ifMatch: p.rev, body: { message: '子ども向けのお金の教室で、勧誘ではありません' } });
    expect(appealed.body).toMatchObject({ state: 'appealed', appeal: { message: '子ども向けのお金の教室で、勧誘ではありません' } });

    const appeals = await call(operator, 'GET', '/api/admin/studio/appeals');
    expect(appeals.body.items.map((i: { studioId: string }) => i.studioId)).toEqual([id]);
    p = appeals.body.items[0];
    expect((await call(operator, 'POST', `/api/admin/studio/studios/${id}/reject`, { ifMatch: p.rev, body: {} })).body.code).toBe('invalid_request');
    const published = await call(operator, 'POST', `/api/admin/studio/studios/${id}/publish`, { ifMatch: p.rev, body: { message: '内容を確かめました' } });
    expect(published.body).toMatchObject({ state: 'live', decision: { message: '内容を確かめました' } });
    expect(invoked).toContainEqual({ publish: id });
    expect((await call(operator, 'GET', '/api/admin/studio/appeals')).body.items).toEqual([]);
    expect(notices.at(-1)).toMatchObject({ event: 'studio.published', publisherId, studioId: id });
  });

  it('check their times, cells and hours', async () => {
    await approved();
    const bad = async (body: object) => (await call(alice, 'POST', '/api/studio/studios', { body: { ...STUDIO, ...body } })).body.code;
    // The category is one of the nine (platform API-MATERIALS「スタジオの分類」).
    expect(await bad({ category: undefined })).toBe('invalid_request');
    expect(await bad({ category: 'bars' })).toBe('invalid_request');
    expect(await bad({ cells: [] })).toBe('invalid_request');
    expect(await bad({ cells: ['xn77h2', 'xn77h2'] })).toBe('invalid_request');
    expect(await bad({ cells: ['xn77h'] })).toBe('invalid_request');
    expect(await bad({ endsAt: '2026-10-31T12:00:00.000Z' })).toBe('invalid_request');
    expect(await bad({ endsAt: '2026-12-15T00:00:00.000Z' })).toBe('invalid_request');
    expect(await bad({ startsAt: '2026-12-15T00:00:00.000Z', endsAt: '2026-12-16T00:00:00.000Z' })).toBe('invalid_request');
    expect(await bad({ hours: { from: '18:00', to: '10:00' } })).toBe('invalid_request');
    expect(await bad({ audio: { bytes: 600_000 } })).toBe('invalid_request');
  });
});

describe('suspending and revoking', () => {
  it('takes live studios down, blocks new ones, and resumes', async () => {
    const publisherId = await approved();
    const id = (await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.studio.studioId as string;
    const rev = (await call(operator, 'GET', `/api/admin/publishers/${publisherId}/studio`)).body.rev;
    const tooShort = await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/suspend`, { ifMatch: rev, body: { reason: '4.3', until: '2026-11-05T00:00:00.000Z' } });
    expect(tooShort.body.code).toBe('invalid_request');
    const suspended = await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/suspend`, { ifMatch: rev, body: { reason: '4.3 軽い違反を直さない', until: '2026-12-31T00:00:00.000Z' } });
    expect(suspended.body).toMatchObject({ status: 'suspended', suspendedUntil: '2026-12-31T00:00:00.000Z' });
    expect((await call(alice, 'GET', '/api/studio/studios')).body.items[0].state).toBe('suspended');
    expect(await cellCopy('xn77h2', id)).toBeUndefined();
    expect((await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.code).toBe('studio_not_approved');

    const resumed = await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/resume`, { ifMatch: suspended.body.rev });
    expect(resumed.body.status).toBe('approved');
    expect(resumed.body.reason).toBeUndefined();
    expect((await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).status).toBe(201);
  });

  it('a suspension that has run out counts as approved', async () => {
    const publisherId = await approved();
    const rev = (await call(operator, 'GET', `/api/admin/publishers/${publisherId}/studio`)).body.rev;
    await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/suspend`, { ifMatch: rev, body: { reason: 'r', until: '2026-12-01T03:00:00.000Z' } });
    clock = Date.parse('2026-12-02T00:00:00.000Z');
    expect((await call(alice, 'GET', '/api/studio')).body.status).toBe('approved');
    expect((await call(alice, 'POST', '/api/studio/studios', { body: { ...STUDIO, startsAt: '2026-12-02T00:00:00.000Z', endsAt: '2026-12-03T00:00:00.000Z' } })).status).toBe(201);
  });

  it('revoking removes studios and keeps the provider out for a year', async () => {
    const publisherId = await approved();
    await call(alice, 'POST', '/api/studio/studios', { body: STUDIO });
    const rev = (await call(operator, 'GET', `/api/admin/publishers/${publisherId}/studio`)).body.rev;
    const revoked = await call(operator, 'POST', `/api/admin/publishers/${publisherId}/studio/revoke`, { ifMatch: rev, body: { reason: '2.2.12 なりすまし' } });
    expect(revoked.body).toMatchObject({ status: 'revoked', reapplyAfter: expect.stringMatching(/^2027-10-31/) });
    expect((await call(alice, 'GET', '/api/studio/studios')).body.items[0].state).toBe('removed');
    expect((await call(alice, 'POST', '/api/studio/application', { body: APPLICATION })).body.code).toBe('invalid_state');
    clock = Date.parse('2027-11-01T00:00:00.000Z');
    expect((await call(alice, 'POST', '/api/studio/application', { body: APPLICATION })).body.status).toBe('requested');
    expect(notices.map((n) => n.event)).toContain('studio.revoked');
  });

  it('is written to the audit log', async () => {
    const publisherId = await approved();
    const audit = await deps.db.send(
      new QueryCommand({ TableName: deps.table, IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :t', ExpressionAttributeValues: { ':t': `TARGET#PUB#${publisherId}` } }),
    );
    expect((audit.Items ?? []).map((a) => a.action)).toEqual(expect.arrayContaining(['studio.apply', 'studio.approve']));
  });
});

describe('without the studio', () => {
  it('answers 404', async () => {
    await account(alice, 'x');
    delete deps.local;
    expect((await call(alice, 'GET', '/api/studio/studios')).status).toBe(404);
  });
});

describe('after things are up (K-17, K-18)', () => {
  const put = (Item: Record<string, unknown>) => deps.db.send(new PutCommand({ TableName: studioTable, Item }));
  const studioGet = async (PK: string, SK: string) => (await deps.db.send(new GetCommand({ TableName: studioTable, Key: { PK, SK } }))).Item;

  /** A live studio that reports stopped, as the studio's API leaves it. */
  async function reportedStudio() {
    await approved();
    const id = (await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.studio.studioId as string;
    for (const cell of STUDIO.cells) await deps.db.send(new DeleteCommand({ TableName: studioTable, Key: { PK: `CELL#${cell}`, SK: `P#${id}` } }));
    await deps.db.send(new UpdateCommand({
      TableName: studioTable, Key: { PK: `STUDIO#${id}`, SK: 'STUDIO' },
      UpdateExpression: 'SET #s = :s, reports = :r', ExpressionAttributeNames: { '#s': 'state' }, ExpressionAttributeValues: { ':s': 'suspended', ':r': 1 },
    }));
    await put({ PK: 'QUEUE#REPORTED_STUDIO', SK: id, type: 'studio', firstAt: '2026-10-31T04:00:00.000Z', lastAt: '2026-10-31T04:00:00.000Z', reasons: new Set(['danger']) });
    return id;
  }

  it('restores a studio that reports stopped, back into its cells', async () => {
    const id = await reportedStudio();
    const list = await call(operator, 'GET', '/api/admin/studio/reported');
    expect(list.body.items).toEqual([expect.objectContaining({ reports: 1, reasons: ['danger'], studio: expect.objectContaining({ studioId: id, state: 'suspended' }) })]);
    expect((await call(alice, 'GET', '/api/admin/studio/reported')).body.code).toBe('forbidden');
    const rev = list.body.items[0].studio.rev;
    const restored = await call(operator, 'POST', `/api/admin/studio/studios/${id}/restore`, { ifMatch: rev, body: {} });
    expect(restored.body.state).toBe('live');
    expect(await cellCopy('xn77h2', id)).toMatchObject({ id, providerName: '谷中銀座商店会' });
    expect((await call(operator, 'GET', '/api/admin/studio/reported')).body.items).toEqual([]);
    expect(notices.at(-1)).toMatchObject({ event: 'studio.restored', studioId: id });
  });

  it('restores who may read a studio out, and that it is paid for (REQ-STUDIO D-30)', async () => {
    const id = await reportedStudio();
    await deps.db.send(new UpdateCommand({ TableName: studioTable, Key: { PK: `STUDIO#${id}`, SK: 'STUDIO' }, UpdateExpression: 'SET publishers = :p, ad = :ad', ExpressionAttributeValues: { ':p': ['sg1a'], ':ad': true } }));
    const rev = (await call(operator, 'GET', '/api/admin/studio/reported')).body.items[0].studio.rev;
    await call(operator, 'POST', `/api/admin/studio/studios/${id}/restore`, { ifMatch: rev, body: {} });
    expect(await cellCopy('xn77h2', id)).toMatchObject({ publishers: ['sg1a'], ad: true });
  });

  it('removes a reported studio, with a reason, and tells its provider', async () => {
    const id = await reportedStudio();
    const rev = (await call(operator, 'GET', '/api/admin/studio/reported')).body.items[0].studio.rev;
    expect((await call(operator, 'POST', `/api/admin/studio/studios/${id}/remove`, { ifMatch: rev, body: {} })).body.code).toBe('invalid_request');
    const removed = await call(operator, 'POST', `/api/admin/studio/studios/${id}/remove`, { ifMatch: rev, body: { reason: '2.2.1 安全を損なう誘い' } });
    expect(removed.body.state).toBe('removed');
    expect(notices.at(-1)).toMatchObject({ event: 'studio.removed', message: '2.2.1 安全を損なう誘い' });
  });

  it('shows reported notes without their device, restores them or removes them and bans the device', async () => {
    const id = '01JBX0000000000000000000N1';
    const note = { id, text: '今ここに赤い服の〇〇さんがいる', cell: 'xn77h2b', expiresAt: '2026-11-01T03:00:00.000Z', author: 'install-x', state: 'hidden', likes: 0 };
    await put({ PK: `NOTE#${id}`, SK: 'NOTE', ...note, reports: 3, createdAt: '2026-10-31T02:00:00.000Z', GSI1PK: 'AUTHOR#install-x', GSI1SK: note.expiresAt });
    await put({ PK: 'CELL#xn77h2', SK: `N#${id}`, ...note });
    await put({ PK: 'QUEUE#REPORTED_NOTE', SK: id, type: 'note', firstAt: '2026-10-31T02:30:00.000Z', lastAt: '2026-10-31T02:40:00.000Z', reasons: new Set(['harassment']) });

    const list = await call(operator, 'GET', '/api/admin/notes/reported');
    expect(list.body.items).toEqual([expect.objectContaining({ noteId: id, text: note.text, state: 'hidden', reports: 3, reasons: ['harassment'] })]);
    expect(JSON.stringify(list.body)).not.toContain('install-x');

    expect((await call(operator, 'POST', `/api/admin/notes/${id}/restore`, { body: {} })).body.state).toBe('active');
    expect((await studioGet('CELL#xn77h2', `N#${id}`))?.state).toBe('active');

    await put({ PK: 'QUEUE#REPORTED_NOTE', SK: id, type: 'note', firstAt: '2026-10-31T02:30:00.000Z', reasons: new Set(['harassment']) });
    const removed = await call(operator, 'POST', `/api/admin/notes/${id}/remove`, { body: { reason: '利用規約 2-3 人の居場所', ban: { days: 30 } } });
    expect(removed.body).toEqual({ noteId: id, state: 'removed', ban: { until: expect.stringMatching(/^2026-11-30/) } });
    expect((await studioGet(`NOTE#${id}`, 'NOTE'))?.text).toBeUndefined();
    expect(await studioGet('CELL#xn77h2', `N#${id}`)).toBeUndefined();
    expect((await studioGet('BAN#install-x', 'BAN'))?.until).toMatch(/^2026-11-30/);

    const bans = await call(operator, 'GET', '/api/admin/notes/bans');
    expect(bans.body.items).toEqual([{ noteId: id, reason: '利用規約 2-3 人の居場所', createdAt: expect.any(String), until: expect.stringMatching(/^2026-11-30/) }]);
    expect(JSON.stringify(bans.body)).not.toContain('install-x');
    expect((await call(operator, 'DELETE', `/api/admin/notes/bans/${id}`)).status).toBe(204);
    expect(await studioGet('BAN#install-x', 'BAN')).toBeUndefined();
    expect((await call(operator, 'DELETE', `/api/admin/notes/bans/${id}`)).status).toBe(404);
  });

  it('still bans the device of a reported note that expired, without its text', async () => {
    const id = '01JBX0000000000000000000N2';
    await put({ PK: `NOTE#${id}`, SK: 'AUTHOR', author: 'install-y', expiresAt: '2026-10-31T02:50:00.000Z', createdAt: '2026-10-31T01:50:00.000Z' });
    await put({ PK: 'QUEUE#REPORTED_NOTE', SK: id, type: 'note', firstAt: '2026-10-31T02:30:00.000Z', reasons: new Set(['danger']) });
    const list = await call(operator, 'GET', '/api/admin/notes/reported');
    expect(list.body.items).toEqual([{ noteId: id, state: 'expired', expiresAt: '2026-10-31T02:50:00.000Z', createdAt: '2026-10-31T01:50:00.000Z', firstAt: '2026-10-31T02:30:00.000Z', lastAt: '2026-10-31T02:30:00.000Z', reasons: ['danger'] }]);
    expect((await call(operator, 'POST', `/api/admin/notes/${id}/restore`, { body: {} })).body.code).toBe('invalid_state');
    const removed = await call(operator, 'POST', `/api/admin/notes/${id}/remove`, { body: { reason: '利用規約 2-1', ban: { days: 7 } } });
    expect(removed.body).toEqual({ noteId: id, state: 'removed', ban: { until: expect.any(String) } });
    expect((await studioGet('BAN#install-y', 'BAN'))?.until).toBeDefined();
    expect(await studioGet(`NOTE#${id}`, 'NOTE')).toBeUndefined();
    expect((await call(operator, 'GET', '/api/admin/notes/reported')).body.items).toEqual([]);
    expect((await call(operator, 'POST', `/api/admin/notes/${id}/remove`, { body: { reason: 'x' } })).body.code).toBe('invalid_state');
  });

  it('closes and opens areas', async () => {
    expect((await call(operator, 'POST', '/api/admin/local/areas', { body: { cell: 'xn77h', reason: '小学校の周り' } })).status).toBe(201);
    expect((await call(operator, 'POST', '/api/admin/local/areas', { body: { cell: 'xn7', reason: '広すぎる' } })).body.code).toBe('invalid_request');
    expect((await call(operator, 'GET', '/api/admin/local/areas')).body.items).toEqual([{ cell: 'xn77h', reason: '小学校の周り', createdAt: expect.any(String) }]);
    expect((await call(alice, 'POST', '/api/admin/local/areas', { body: { cell: 'xn77h', reason: 'x' } })).body.code).toBe('forbidden');
    expect((await call(operator, 'DELETE', '/api/admin/local/areas/xn77h')).status).toBe(204);
    expect((await call(operator, 'DELETE', '/api/admin/local/areas/xn77h')).status).toBe(404);
  });

  it('gives the provider day counts as API-LOCAL-MATERIALS buckets', async () => {
    await approved();
    const id = (await call(alice, 'POST', '/api/studio/studios', { body: STUDIO })).body.studio.studioId as string;
    await put({ PK: `STATS#${id}`, SK: 'DAY#2026-10-31', heard: 2, opened: 1 });
    await put({ PK: `STATS#${id}`, SK: 'DAY#2026-11-01', heard: 12, opened: 0 });
    // The channels' part, under a key of its own so that the total stays 14 (REQ-STUDIO D-26).
    await put({ PK: `CHSTATS#${id}`, SK: 'DAY#2026-10-31#tokyo-guide', heard: 2 });
    await put({ PK: `CHSTATS#${id}`, SK: 'DAY#2026-11-01#tokyo-guide', heard: 1 });
    await put({ PK: `CHSTATS#${id}`, SK: 'DAY#2026-11-01#builtin', heard: 11 });
    await put({ PK: `CHSTATS#${id}`, SK: 'DAY#2026-11-01#asakusa-guide', heard: 2 });
    await put({ PK: `CHSTATS#${id}`, SK: 'DAY#2026-11-01#made-up', heard: 30 });
    for (const [channelId, name] of [['tokyo-guide', '東京めぐりガイド'], ['asakusa-guide', '浅草界隈ガイド']]) {
      await deps.db.send(new PutCommand({ TableName: deps.table, Item: { PK: `CH#${channelId}`, SK: 'CH', latestApproved: { name } } }));
    }
    const stats = await call(alice, 'GET', `/api/studio/studios/${id}/stats`);
    expect(stats.body).toEqual({
      studioId: id,
      total: { heard: { atLeast: 10 }, opened: null },
      days: [{ date: '2026-10-31', heard: null, opened: null }, { date: '2026-11-01', heard: { atLeast: 10 }, opened: null }],
      channels: [{ heard: { atLeast: 10 } }, { channelId: 'tokyo-guide', name: '東京めぐりガイド', heard: { atLeast: 3 } }],
    });
    await account(bob, 'b');
    expect((await call(bob, 'GET', `/api/studio/studios/${id}/stats`)).status).toBe(404);
  });
});
