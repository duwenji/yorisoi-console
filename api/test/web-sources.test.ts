import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APPS, type Deps } from '../src/console/deps.js';
import type { Caller } from '../src/console/http.js';
import { route } from '../src/console/router.js';
import { CursorCodec } from '../src/console/util.js';
import { sameSite, siteOf } from '../src/console/web-sources.js';
import { freshTable, startDynamoLocal } from './dynamo-local.js';
import { memoryDrafts } from './drafts-fake.js';

// DES-015: the ledger and the exclusion list, decided on the operator's screen and delivered as files.

const operator: Caller = { sub: 'op-1', roles: ['operator'] };
const publisher: Caller = { sub: 'sub-alice', roles: ['publisher'] };

let local: Awaited<ReturnType<typeof startDynamoLocal>>;
let deps: Deps;
let clock: number;
let files: Record<string, string>;
let invalidated: string[];
let candidates: Record<string, string>;

beforeAll(async () => {
  local = await startDynamoLocal();
}, 120_000);
afterAll(() => local?.stop());

const CANDIDATES = {
  prefecture: '18',
  generatedAt: '2026-11-22T12:00:00Z',
  scenes: ['livelihood', 'events'],
  rows: [
    { code: '180009', name: '福井県', kind: 'prefecture', site: 'https://www.pref.fukui.lg.jp/', wikidata: 'Q1', check: 'ok', why: [], reads: [{ url: 'https://www.pref.fukui.lg.jp/news.xml', form: 'feed', title: '新着' }] },
    { code: '182010', name: '福井県福井市', kind: 'municipality', site: 'https://www.city.fukui.lg.jp/', wikidata: 'Q2', check: 'ok', why: [], reads: [{ url: 'https://www.city.fukui.lg.jp/news.html', form: 'list', title: '新着一覧' }] },
    { code: '182028', name: '福井県敦賀市', kind: 'municipality', site: 'https://www.city.tsuruga.lg.jp/', wikidata: 'Q3', check: 'review', why: ['題名・見出しに「敦賀市」がない'], reads: [] },
    { code: '182044', name: '福井県小浜市', kind: 'municipality', site: 'https://www1.city.obama.fukui.jp/', wikidata: 'Q4', check: 'unreadable', why: ['HTTP 403'], reads: [] },
  ],
};

beforeEach(async () => {
  const { db, table } = await freshTable(local.endpoint);
  clock = Date.parse('2026-11-22T03:00:00.000Z');
  files = {};
  invalidated = [];
  candidates = { '18': JSON.stringify(CANDIDATES) };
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
    webSources: {
      readCandidates: async (pp) => candidates[pp],
      put: async (key, body) => void (files[key] = body),
      invalidate: async (paths) => void invalidated.push(...paths),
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

const rowOf = async (id: string) => (await call(operator, 'GET', '/api/admin/ledger/18')).body.items.find((r: { id: string }) => r.id === id);

describe('the songs a cue may play', () => {
  it('are those delivered now, with a URL to listen to each', async () => {
    expect((await call(publisher, 'GET', '/api/songs')).status).toBe(404);
    const catalog = { songs: [{ id: 'hana', title: '花', romaji: 'Hana', seasons: ['spring'], note: '隅田川の春', file: 'hana-1.m4a', bytes: 1 }] };
    deps.songs = { readCatalog: async () => JSON.stringify(catalog), presign: async (file) => `https://signed/${file}` };
    expect((await call(publisher, 'GET', '/api/songs')).body).toEqual({
      items: [{ songId: 'hana', title: '花', romaji: 'Hana', seasons: ['spring'], note: '隅田川の春', audioUrl: 'https://signed/hana-1.m4a' }],
    });
    deps.songs.readCatalog = async () => undefined;
    expect((await call(publisher, 'GET', '/api/songs')).body).toEqual({ items: [] });
  });
});

describe('the ledger (DES-015 W-1〜W-7・W-13〜W-16)', () => {
  it('is for operators only, and needs the spot tiles', async () => {
    expect((await call(publisher, 'GET', '/api/admin/ledger')).status).toBe(403);
    delete deps.webSources;
    expect((await call(operator, 'GET', '/api/admin/ledger')).status).toBe(404);
  });

  it('takes the candidates, adopts the checked rows at once, and publishes a file that meets the schema', async () => {
    expect((await call(operator, 'POST', '/api/admin/ledger/18/import')).body).toEqual({ added: 4, replaced: 0, changed: 0 });
    const summary = (await call(operator, 'GET', '/api/admin/ledger')).body.items.find((p: { prefecture: string }) => p.prefecture === '18');
    expect(summary).toMatchObject({ rows: 4, ok: 2, review: 1, unreadable: 1, pending: 4, version: 0 });

    // Only the two that passed, with something to read (W-16).
    expect((await call(operator, 'POST', '/api/admin/ledger/18/adopt-checked')).body).toEqual({ adopted: 2 });
    expect((await rowOf('m-182028')).decision).toBe('pending');

    const published = await call(operator, 'POST', '/api/admin/ledger/18/publish');
    expect(published.body).toEqual({ prefecture: '18', version: 1, sources: 2 });
    const file = JSON.parse(files['web-sources/18.json']!);
    expect(file).toMatchObject({ version: 1, prefecture: '18', generatedAt: expect.stringMatching(/Z$/) });
    expect(file.sources.map((s: { id: string }) => s.id)).toEqual(['m-182010', 'p-180009']);
    expect(file.sources[0]).toEqual({
      id: 'm-182010', name: '福井県福井市', kind: 'municipality', scope: { level: 'municipality', code: '182010' },
      reads: [{ url: 'https://www.city.fukui.lg.jp/news.html', form: 'list', title: '新着一覧' }], scenes: ['livelihood', 'events'], status: 'ok', checkedAt: '2026-11-22',
    });
    expect(invalidated).toEqual(['/web-sources/18.json']);
    expect((await call(operator, 'POST', '/api/admin/ledger/18/publish')).body.version).toBe(2);

    const audit = await deps.db.send(new QueryCommand({ TableName: deps.table, IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :t', ExpressionAttributeValues: { ':t': 'TARGET#LEDGER#18#m-182010' } }));
    expect(audit.Items?.map((a) => a.action)).toEqual(['ledger.adopted']);
  });

  it('lets the operator fix a row on the same site only, and keeps an unreadable one out', async () => {
    await call(operator, 'POST', '/api/admin/ledger/18/import');
    const tsuruga = await rowOf('m-182028');
    const other = await call(operator, 'PUT', '/api/admin/ledger/18/rows/m-182028', {
      ifMatch: tsuruga.rev, body: { decision: 'edited', reads: [{ url: 'https://www.pref.fukui.lg.jp/news.xml', form: 'feed' }] },
    });
    expect(other.status).toBe(400);
    const fixed = await call(operator, 'PUT', '/api/admin/ledger/18/rows/m-182028', {
      ifMatch: tsuruga.rev, body: { decision: 'edited', name: '敦賀市', reads: [{ url: 'https://www.city.tsuruga.lg.jp/rss/10/list1.xml', form: 'feed', title: '新着' }], scenes: ['events'] },
    });
    expect(fixed.status).toBe(200);
    expect(fixed.body).toMatchObject({ decision: 'edited', name: '敦賀市', scenes: ['events'], decidedBy: 'op-1' });
    // The rev the operator saw is gone.
    expect((await call(operator, 'PUT', '/api/admin/ledger/18/rows/m-182028', { ifMatch: tsuruga.rev, body: { decision: 'unused' } })).status).toBe(412);

    const obama = await rowOf('m-182044');
    const adopt = await call(operator, 'PUT', '/api/admin/ledger/18/rows/m-182044', {
      ifMatch: obama.rev, body: { decision: 'edited', reads: [{ url: 'https://www1.city.obama.fukui.jp/news.xml', form: 'feed' }] },
    });
    expect(adopt.status).toBe(409);
  });

  it('keeps a decided row when the candidates come again, and marks it when they differ', async () => {
    await call(operator, 'POST', '/api/admin/ledger/18/import');
    await call(operator, 'POST', '/api/admin/ledger/18/adopt-checked');
    const moved = structuredClone(CANDIDATES);
    moved.generatedAt = '2027-04-01T04:00:00Z';
    moved.rows[1]!.reads = [{ url: 'https://www.city.fukui.lg.jp/news.xml', form: 'feed', title: '新着' }];
    candidates['18'] = JSON.stringify(moved);
    expect((await call(operator, 'POST', '/api/admin/ledger/18/import')).body).toEqual({ added: 0, replaced: 2, changed: 1 });
    const fukui = await rowOf('m-182010');
    expect(fukui).toMatchObject({ decision: 'adopted', candidateChanged: true, reads: [{ url: 'https://www.city.fukui.lg.jp/news.html', form: 'list', title: '新着一覧' }] });
    expect(fukui.candidate.reads[0].url).toBe('https://www.city.fukui.lg.jp/news.xml');
  });

  it('takes a national row by hand, in 00 only', async () => {
    const body = { kind: 'national', name: '気象庁', scope: { level: 'national' }, reads: [{ url: 'https://www.jma.go.jp/jma/press/index.html', form: 'list' }], scenes: ['season'] };
    expect((await call(operator, 'POST', '/api/admin/ledger/18/rows', { body })).status).toBe(400);
    const added = await call(operator, 'POST', '/api/admin/ledger/00/rows', { body: { ...body, id: 'jma' } });
    expect(added.status).toBe(201);
    expect((await call(operator, 'POST', '/api/admin/ledger/00/publish')).body.sources).toBe(1);
    expect(JSON.parse(files['web-sources/00.json']!).sources[0]).toMatchObject({ id: 'jma', kind: 'national', scope: { level: 'national' } });
  });
});

describe('the exclusion list (DES-015 W-8〜W-11・W-15)', () => {
  it('publishes the first, empty version, then only the scope, the kind and the day', async () => {
    expect((await call(operator, 'POST', '/api/admin/web-exclusion/publish')).body).toEqual({ version: 1, entries: 0 });
    expect(JSON.parse(files['web-exclusion.json']!)).toMatchObject({ version: 1, entries: [] });

    const added = await call(operator, 'POST', '/api/admin/web-exclusion/entries', {
      body: { match: { domain: 'Matome.Example.com' }, kind: 'aggregator', reason: 'まとめ記事の量産', trigger: '開発者の記録', publish: true },
    });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ match: { domain: 'matome.example.com' }, published: { version: 2, entries: 1 } });
    const file = JSON.parse(files['web-exclusion.json']!);
    expect(file.entries).toEqual([{ match: { domain: 'matome.example.com' }, kind: 'aggregator', addedAt: '2026-11-22' }]);
    expect(files['web-exclusion.json']).not.toContain('まとめ記事');

    expect((await call(operator, 'DELETE', `/api/admin/web-exclusion/entries/${added.body.entryId}`)).status).toBe(204);
    expect((await call(operator, 'GET', '/api/admin/web-exclusion')).body).toMatchObject({ version: 2, items: [] });
  });

  it('keeps an excluded page out of the ledger, and an opt-out takes the site away everywhere', async () => {
    await call(operator, 'POST', '/api/admin/ledger/18/import');
    await call(operator, 'POST', '/api/admin/web-exclusion/entries', { body: { match: { prefix: 'https://www.pref.fukui.lg.jp/news' }, kind: 'unsuitable-page', reason: '入札' } });
    expect((await call(operator, 'POST', '/api/admin/ledger/18/adopt-checked')).body).toEqual({ adopted: 1 });
    expect((await call(operator, 'POST', '/api/admin/web-exclusion/preview', { body: { match: { domain: 'city.fukui.lg.jp' } } })).body.hits).toEqual([{ prefecture: '18', id: 'm-182010' }]);
    await call(operator, 'POST', '/api/admin/ledger/18/publish');

    const out = await call(operator, 'POST', '/api/admin/web-exclusion/opt-out', { body: { match: { domain: 'city.fukui.lg.jp' }, reason: '市から、機械で読まないでほしいと申し出' } });
    expect(out.status).toBe(200);
    expect(out.body.unused).toEqual([{ prefecture: '18', id: 'm-182010' }]);
    expect(out.body.ledgers).toEqual([{ prefecture: '18', version: 2, sources: 0 }]);
    expect(JSON.parse(files['web-exclusion.json']!).entries.map((e: { kind: string }) => e.kind).sort()).toEqual(['opt-out', 'unsuitable-page']);
    expect((await rowOf('m-182010')).decision).toBe('unused');
  });
});

describe('the same site (DES-015 W-4)', () => {
  it('is the local government\'s domain, or the host without www', () => {
    expect(siteOf('https://www1.city.obama.fukui.jp/')).toBe('city.obama.fukui.jp');
    expect(sameSite('https://www.city.fukui.lg.jp/', 'https://kanko.city.fukui.lg.jp/event.html')).toBe(true);
    expect(sameSite('https://www.city.fukui.lg.jp/', 'https://www.pref.fukui.lg.jp/')).toBe(false);
    expect(sameSite('https://www.fukui-kanko.jp/', 'https://fukui-kanko.jp/news/')).toBe(true);
    expect(sameSite('https://kankou-a.hatenablog.com/', 'https://other.hatenablog.com/')).toBe(false);
    expect(sameSite('https://www.city.fukui.lg.jp/', 'ftp://www.city.fukui.lg.jp/')).toBe(false);
  });
});
