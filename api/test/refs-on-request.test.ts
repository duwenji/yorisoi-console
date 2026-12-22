import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APPS, type Deps } from '../src/console/deps.js';
import type { Caller } from '../src/console/http.js';
import type { RefsRecord } from '../src/console/refs-on-request.js';
import { route } from '../src/console/router.js';
import { CursorCodec } from '../src/console/util.js';
import { freshTable, startDynamoLocal } from './dynamo-local.js';
import { memoryDrafts } from './drafts-fake.js';

// The ties of spots to Wikipedia articles the relay made by place (platform REQ-SPOT-REFERENCES F-37).

const operator: Caller = { sub: 'op-1', roles: ['operator'] };
const publisher: Caller = { sub: 'sub-alice', roles: ['publisher'] };

let local: Awaited<ReturnType<typeof startDynamoLocal>>;
let deps: Deps;
let clock: number;
let records: Record<string, { spots: Record<string, RefsRecord> }>;
let removed: { tile: string; spot: string }[];

beforeAll(async () => {
  local = await startDynamoLocal();
}, 120_000);
afterAll(() => local?.stop());

beforeEach(async () => {
  const { db, table } = await freshTable(local.endpoint);
  clock = Date.parse('2026-11-22T03:00:00.000Z');
  removed = [];
  records = {
    xn77h: { spots: {
      'node/3': { status: 'found', name: '浅草寺', title: '浅草寺', meters: 10, kinds: ['仏教寺院'], at: '2026-12-22' },
      'way/4': { status: 'none', name: '白鬚', title: '白鬚 (台東区)', why: 'another_sort', kinds: ['神社'], at: '2026-12-21' },
    } },
    xn76u: { spots: { 'node/5': { status: 'found', name: 'Park', title: 'Park (横浜市)', meters: 120, kinds: ['都市公園'], at: '2026-12-20' } } },
  };
  deps = {
    db, table,
    now: () => new Date((clock += 1)),
    cursors: new CursorCodec(randomBytes(32)),
    rootPublicKey: '',
    kmsPublicKey: async () => ({ keySpec: undefined, publicKey: new Uint8Array() }),
    requestPublish: async () => {},
    presignUpload: async (key) => ({ url: '', fields: { key } }),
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
    notify: async () => {},
    publishCollection: async () => '',
    drafts: memoryDrafts(),
    apps: { sanpoguide: { ...DEFAULT_APPS.sanpoguide! } },
    refsOnRequest: {
      list: async () => records,
      remove: async (tile, spot) => {
        removed.push({ tile, spot });
        records[tile]!.spots[spot] = { ...records[tile]!.spots[spot]!, status: 'removed', removedAt: '2026-12-22' };
      },
    },
  };
});

async function call(caller: Caller, method: string, path: string, query: Record<string, string> = {}) {
  const res = await route(deps, { method, path, query, body: undefined, caller, requestId: 'req', headers: {} });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

describe('the ties made by place (platform REQ-SPOT-REFERENCES F-37)', () => {
  it('is for operators only, and needs the spot tiles', async () => {
    expect((await call(publisher, 'GET', '/api/admin/refs-on-request')).status).toBe(403);
    delete deps.refsOnRequest;
    expect((await call(operator, 'GET', '/api/admin/refs-on-request')).status).toBe(404);
  });

  it('lists the ties found, the latest first, with the article’s page and the counts', async () => {
    const { status, body } = await call(operator, 'GET', '/api/admin/refs-on-request');
    expect(status).toBe(200);
    expect(body.items.map((r: { spot: string }) => r.spot)).toEqual(['node/3', 'node/5']);
    expect(body.items[0]).toEqual({ tile: 'xn77h', spot: 'node/3', status: 'found', name: '浅草寺', title: '浅草寺', meters: 10, kinds: ['仏教寺院'], at: '2026-12-22',
      url: 'https://ja.wikipedia.org/wiki/%E6%B5%85%E8%8D%89%E5%AF%BA' });
    expect(body.items[1].url).toBe('https://ja.wikipedia.org/wiki/Park_(%E6%A8%AA%E6%B5%9C%E5%B8%82)');
    expect(body.counts).toEqual({ found: 2, none: 1, removed: 0 });
    expect((await call(operator, 'GET', '/api/admin/refs-on-request', { status: 'none' })).body.items[0].why).toBe('another_sort');
    expect((await call(operator, 'GET', '/api/admin/refs-on-request', { status: 'all' })).body.items).toHaveLength(3);
    expect((await call(operator, 'GET', '/api/admin/refs-on-request', { status: 'maybe' })).status).toBe(400);
  });

  it('takes a tie out with the tiles stack’s function, and keeps it in the audit log', async () => {
    expect((await call(operator, 'DELETE', '/api/admin/refs-on-request/xn77h/node/3')).status).toBe(204);
    expect(removed).toEqual([{ tile: 'xn77h', spot: 'node/3' }]);
    expect((await call(operator, 'GET', '/api/admin/refs-on-request', { status: 'removed' })).body.items.map((r: { spot: string }) => r.spot)).toEqual(['node/3']);
    const audit = await deps.db.send(new QueryCommand({ TableName: deps.table, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': 'AUDIT#2026-11' } }));
    expect(audit.Items?.map((i) => [i.action, i.target, i.actorSub])).toEqual([['refs.remove', 'REFS#xn77h#node/3', 'op-1']]);
  });

  it('refuses a bad tile or spot, and a publisher', async () => {
    for (const path of ['/api/admin/refs-on-request/xn77/node/3', '/api/admin/refs-on-request/xn77h/area/3', '/api/admin/refs-on-request/xn77h/node/03'])
      expect((await call(operator, 'DELETE', path)).status).toBe(400);
    expect((await call(publisher, 'DELETE', '/api/admin/refs-on-request/xn77h/node/3')).status).toBe(403);
    expect(removed).toEqual([]);
  });
});
