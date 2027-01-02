import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { check, forbiddenText, slotNote } from '../src/editor/check';
import {
  CHANNEL_FORM_KEYS, blankChannel, blankCollection, fileText, fromPackage, getIn, packageZip, packDraft, resourcesOf, setIn, unpackDraft, withFileText, withList, withManifest, withResources,
  type Draft,
  type Json,
} from '../src/editor/draft';
import { activityOptions } from '../src/pages/publisher/editor-vocabulary';

// DES-014: the draft's form (R-3), keeping what the screens don't edit (R-11), and the screen's checks (R-9).

const ACCOUNT = 'sg1abcdefghijklmnopqrstuvwxyz234567';
const ctx = { id: 'kamakura-history', accountId: ACCOUNT, latestApprovedVersion: 2 };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

/** A channel the screen should take: the blank one filled in. */
function good(): Draft {
  let d = blankChannel('kamakura-history', ACCOUNT, 3);
  d = withManifest(d, ['name'], '鎌倉歴史散歩');
  d = withManifest(d, ['summary'], '鎌倉の寺社と武士の歴史を、語り部の口調で');
  d = withManifest(d, ['greeting'], 'ここからは、鎌倉の歴史をたどりながら歩きましょう。');
  return withFileText(d, 'prompts/guide/focus.md', '- 由来と、関わった人物を中心に話す\n');
}
const where = (d: Draft, c: Parameters<typeof check>[1] = ctx) => check(d, c).map((p) => p.where);

describe('the choice of activities', () => {
  it('offers cycle only to a draft that already has it', () => {
    expect(activityOptions([])).toEqual(['walk', 'travel']);
    expect(activityOptions(['walk', 'cycle'])).toEqual(['walk', 'cycle', 'travel']);
  });
});

describe('the draft', () => {
  it('round-trips through the stored ZIP, with fields the screens do not edit', () => {
    let d = withManifest(good(), ['selectors'], [{ as: 'nearby', tags: ['history'] }]);
    d = withManifest(d, ['x-future'], { keep: true });
    d = { ...d, listing: { description: '説明', tags: ['history'] }, icon: PNG };
    const back = unpackDraft(packDraft(d), 'channel');
    expect(back).toEqual(d);
    expect(Object.keys(unzipSync(packDraft(d))).sort()).toEqual(['draft.json', 'icon.png', 'package/channel.json', 'package/prompts/guide/focus.md']);
  });

  it('starts from a package, dropping its signature, and gives the package back unsigned', () => {
    const manifest = { ...good().manifest, unknown: 1 };
    const zip = zipSync({ 'channel.json': strToU8(JSON.stringify(manifest)), 'signature.json': strToU8('{}'), 'prompts/guide/focus.md': strToU8('- 話す\n'), 'prompts/': new Uint8Array() });
    const d = fromPackage(zip, 'channel');
    expect(d.manifest).toEqual(manifest);
    expect(Object.keys(d.files)).toEqual(['prompts/guide/focus.md']);
    const pkg = unzipSync(packageZip(d));
    expect(Object.keys(pkg).sort()).toEqual(['channel.json', 'prompts/guide/focus.md']);
    expect(JSON.parse(strFromU8(pkg['channel.json']!))).toEqual(manifest);
    expect(() => fromPackage(zipSync({ 'prompts/a.md': strToU8('x') }), 'channel')).toThrow('channel.json がありません');
  });

  it('removes an emptied text and the files no resource points at', () => {
    let d = withFileText(good(), 'prompts/guide/focus.md', '');
    expect(d.files['prompts/guide/focus.md']).toBeUndefined();
    d = withResources(d, [{ id: 'intro', type: 'text', file: 'resources/text/intro.md' }]);
    d = withFileText(d, 'resources/text/intro.md', '鶴岡八幡宮の由来');
    expect(fileText(d, 'resources/text/intro.md')).toBe('鶴岡八幡宮の由来');
    d = withResources(d, []);
    expect(d.files).toEqual({});
    expect(withList(d, 'cues', []).manifest.cues).toBeUndefined();
  });

  it('leaves the fields the forms edit, calendar among them, out of the box of other fields', () => {
    expect(CHANNEL_FORM_KEYS).toEqual(expect.arrayContaining(['talk', 'spots', 'calendar']));
  });

  it('starts a channel with the calendar on, as the other optional events', () => {
    expect(getIn(blankChannel('kamakura-history', ACCOUNT, 1).manifest, ['talk', 'events', 'calendar'])).toBe(true);
  });

  it('sets and reads nested fields without touching the others', () => {
    const m = { talk: { level: 'normal', events: { spot: true } }, keep: 1 };
    const next = setIn(m, ['talk', 'events', 'rest'], false);
    expect(next).toEqual({ talk: { level: 'normal', events: { spot: true, rest: false } }, keep: 1 });
    expect(m.talk.events).toEqual({ spot: true });
    expect(getIn(setIn(m, ['talk', 'level'], undefined), ['talk'])).toEqual({ events: { spot: true } });
    expect(setIn({ list: [1, 2] }, ['list', 1], 3)).toEqual({ list: [1, 3] });
  });
});

describe('the screen’s checks (R-9)', () => {
  it('take a filled-in channel', () => {
    expect(check(good(), ctx)).toEqual([]);
  });

  it('find what the machine review would turn away', () => {
    const blank = blankChannel('kamakura-history', ACCOUNT, 2);
    expect(where(blank)).toEqual(expect.arrayContaining(['基本: 版', '基本: 名前', '基本: 要約', '基本: あいさつ']));
    expect(where(withManifest(good(), ['publisher'], 'sg1other'))).toEqual(['基本: publisher']);
    expect(where(withManifest(good(), ['name'], 'あ'.repeat(21)))).toEqual(['基本: 名前']);
    expect(where(withManifest(good(), ['spots'], { prefer: ['temple'], skip: ['temple'] }))).toEqual(['話し方: スポット']);
    expect(where(withManifest(good(), ['activities'], ['run']))).toEqual(['基本: 過ごし方']);
    expect(where(withFileText(good(), 'prompts/guide/persona.md', 'あ'.repeat(601)))).toEqual(['プロンプト prompts/guide/persona.md']);
    expect(where(withFileText(good(), 'notes.txt', 'x'))).toEqual(['ファイル']);
  });

  it('take the calendar kinds a channel puts first or leaves out, and find their problems (REQ-KOYOMI F-23)', () => {
    expect(check(withManifest(good(), ['calendar'], { prefer: ['kou'], skip: ['rokuyou'] }), ctx)).toEqual([]);
    expect(check(withManifest(good(), ['calendar'], { skip: ['rokuyou'] }), ctx)).toEqual([]);
    expect(where(withManifest(good(), ['calendar'], { prefer: ['kou'], skip: ['kou'] }))).toEqual(['話し方: 暦']);
    expect(where(withManifest(good(), ['calendar'], { skip: ['horoscope'] }))).toEqual(['話し方: 話さない暦']);
    expect(where(withManifest(good(), ['calendar'], { prefer: 'kou' }))).toEqual(['話し方: 先に話す暦']);
    expect(where(withManifest(good(), ['calendar'], 'kou'))).toEqual(['話し方: 暦']);
  });

  it('take the preparer’s agent, and find what the machine review would turn away (platform AGENT A-9)', () => {
    const agent = {
      mode: 'plan', scenes: ['calendar', 'season', 'events'], paths: ['calendar>season'], topics: ['眼鏡'],
      sources: [{ name: '鯖江市の観光', urls: ['https://sabae.example/news/'], scenes: ['events'] }],
      skip: ['association', 'matome.example.com', 'https://www.city.example.lg.jp/nyusatsu/'],
    };
    expect(check(withManifest(good(), ['agent'], agent), ctx)).toEqual([]);
    expect(check(withManifest(good(), ['agent'], { mode: 'plan' }), ctx)).toEqual([]);
    expect(where(withManifest(good(), ['agent'], { ...agent, mode: 'auto' }))).toEqual(['準備役: 使う']);
    expect(where(withManifest(good(), ['agent'], { ...agent, paths: ['calendar>spot'] }))).toEqual(['準備役: 筋の型 calendar>spot']);
    expect(where(withManifest(good(), ['agent'], { ...agent, paths: ['calendar>livelihood'] }))).toEqual(['準備役: 筋の型 calendar>livelihood']);
    expect(where(withManifest(good(), ['agent'], { ...agent, sources: [{ name: 'x', urls: ['http://a.example/'], scenes: ['events'] }] }))).toEqual(['準備役: 出どころ 1 URL']);
    expect(where(withManifest(good(), ['agent'], { ...agent, skip: ['blogs'] }))).toEqual(['準備役: 使わない出どころ']);
    expect(where(withManifest(good(), ['agent'], { ...agent, topics: ['https://a.example/'] }))).toEqual(['準備役: 話題 1']);
  });

  it('know the slots’ forbidden text (API-CHANNEL-PACKAGE F-2)', () => {
    expect(forbiddenText('- 由来を話す\n')).toBeUndefined();
    expect(forbiddenText('詳しくは https://example.com')).toMatch('URL');
    expect(forbiddenText('# 見出し')).toMatch('見出し');
    expect(forbiddenText('{{name}}')).toMatch('{{');
    expect(forbiddenText('a\r\nb')).toMatch('CR');
  });

  it('tell that a focus over 1,000 characters needs a newer app, without refusing it', () => {
    const focus = 'prompts/guide/focus.md';
    expect(slotNote(focus, 'あ'.repeat(1000))).toBeUndefined();
    expect(slotNote(focus, `${'あ'.repeat(1000)}\n`)).toBeUndefined();
    expect(slotNote(focus, 'あ'.repeat(1001))).toMatch('対応した版のアプリでだけ');
    expect(slotNote('prompts/companion/topics.md', 'あ'.repeat(1001))).toBeUndefined();
    expect(where(withFileText(good(), focus, 'あ'.repeat(1001)))).toEqual([]);
  });

  it('check a song at a place: last, one, after something said, at one spot or point', () => {
    const base = good();
    const problems = (cue: Json) => check(withList(base, 'cues', [cue]), ctx).filter((p) => p.where.startsWith('きっかけ')).map((p) => p.message);
    const spot = { type: 'spot', osm: 'node/1' };
    const song = { as: 'song', song: 'hana' };
    const speak = { as: 'speak', source: 'builtin:ai-guide' };
    expect(problems({ id: 'a', trigger: spot, narration: 'add', present: [song] })).toEqual([]);
    expect(problems({ id: 'a', trigger: { type: 'point', lat: 35.3, lon: 139.5, radiusM: 40 }, present: [speak, song] })).toEqual([]);
    expect(problems({ id: 'a', trigger: spot, present: [song] })).toHaveLength(1);
    expect(problems({ id: 'a', trigger: spot, present: [song, speak] })).toHaveLength(1);
    expect(problems({ id: 'a', trigger: { type: 'event', event: 'start' }, present: [speak, song] })).toHaveLength(1);
    expect(problems({ id: 'a', trigger: spot, present: [speak, { as: 'song', song: '' }] })).toHaveLength(1);
    expect(problems({ id: 'a', trigger: spot, present: [speak, { ...song, source: 'builtin:ai-guide' }] })).toHaveLength(1);
  });

  it('check resources, cues and declared collections together', () => {
    let d = withResources(good(), [
      { id: 'intro', type: 'text', file: 'resources/text/intro.md' },
      { id: 'photo', type: 'image', file: 'resources/img/photo.png', alt: '本宮', credit: { author: '不明', license: 'PD' } },
    ]);
    d = withFileText(d, 'resources/text/intro.md', '鶴岡八幡宮の由来');
    d = { ...d, files: { ...d.files, 'resources/img/photo.png': PNG } };
    d = withList(d, 'cues', [
      { id: 'hachimangu', trigger: { type: 'spot', osm: 'way/123456', name: '鶴岡八幡宮' }, present: [{ as: 'speak', resource: 'intro' }, { as: 'card', resource: 'photo' }] },
      { id: 'daibutsu', trigger: { type: 'spot', osm: 'way/234567' }, present: [{ as: 'card', source: ['kamakura#daibutsu', 'builtin:commons-photo'] }] },
    ]);
    d = withList(d, 'collections', [{ as: 'kamakura', id: 'kamakura-audio-guide', minVersion: 1 }]);
    expect(check(d, ctx)).toEqual([]);
    // A tick cue may show the channel's own material, repeat it and wait a gap of its own.
    expect(check(withList(d, 'cues', [...(d.manifest.cues as Json[]),
      { id: 'chime', trigger: { type: 'event', event: 'tick' }, repeat: 'oncePerDay', gapMin: 10, present: [{ as: 'speak', resource: 'intro' }] }]), ctx)).toEqual([]);

    // A photo read out, a missing resource, an undeclared alias, a declaration no cue uses.
    const bad = withList(withList(d, 'collections', [{ as: 'kamakura', id: 'kamakura-audio-guide', minVersion: 1 }, { as: 'unused', id: 'other-guide', minVersion: 1 }]), 'cues', [
      { id: 'a', trigger: { type: 'spot', osm: 'way/1' }, present: [{ as: 'speak', resource: 'photo' }] },
      { id: 'b', trigger: { type: 'point', lat: 35.32, lon: 139.55, radiusM: 10 }, present: [{ as: 'play', resource: 'none' }] },
      { id: 'c', trigger: { type: 'event', event: 'idle' }, repeat: 'once', present: [{ as: 'speak', source: 'builtin:note' }] },
      { id: 'e', trigger: { type: 'event', event: 'tick' }, gapMin: 0, present: [{ as: 'speak', source: 'nobody#x' }] },
      { id: 'f', trigger: { type: 'spot', osm: 'way/3' }, gapMin: 10, present: [{ as: 'speak', resource: 'intro' }] },
      { id: 'd', trigger: { type: 'spot', osm: 'way/2' }, present: [{ as: 'speak', source: 'kamakura' }] },
    ]);
    const messages = check(bad, ctx).map((p) => `${p.where}: ${p.message}`);
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringContaining('speak で image の素材は出せません'),
      expect.stringContaining('素材 none がありません'),
      expect.stringContaining('半径は 20〜300m'),
      expect.stringContaining('繰り返しを書けません'),
      expect.stringContaining('間（gapMin）は 1〜60 分の整数です'),
      expect.stringContaining('間（gapMin）は語りの合間のきっかけだけです'),
      expect.stringContaining('宣言していない素材集・基準 nobody'),
      expect.stringContaining('素材集 unused: どのきっかけでも使っていません'),
    ]));
    // A resource whose file went, and a file no resource points at.
    const files = { ...d.files, 'resources/img/old.png': PNG };
    delete files['resources/img/photo.png'];
    expect(where({ ...d, files })).toEqual(expect.arrayContaining(['素材 photo', 'ファイル']));
  });

  it('take a collection with a subject and tags, and find its problems', () => {
    let d = blankCollection('kamakura-audio-guide', ACCOUNT, 1);
    d = withManifest(d, ['name'], '鎌倉音声ガイド');
    d = withManifest(d, ['summary'], '寺社の音声ガイド');
    d = withResources(d, [
      { id: 'intro', type: 'text', file: 'resources/text/intro.md', tags: ['history'], about: { type: 'spot', osm: 'way/123456', name: '鶴岡八幡宮', lat: 35.326, lon: 139.5565 } },
      {
        id: 'audio', type: 'audio', url: 'https://cdn.example.com/a.ogg', sha256: 'a'.repeat(64), size: 1000, durationSec: 60, mime: 'audio/ogg', transcript: 'intro',
        credit: { author: '観光協会', license: 'permission' },
      },
    ]);
    d = withFileText(d, 'resources/text/intro.md', '鶴岡八幡宮の由来');
    const c = { id: 'kamakura-audio-guide', accountId: ACCOUNT };
    expect(check(d, c)).toEqual([]);
    expect(where(withManifest(d, ['grants', 'publishers'], ['nobody']), c)).toEqual(['利用許諾: チャンネル提供者']);
    const noPlace = withResources(d, [...resourcesOf(d), { id: 'x', type: 'text', file: 'resources/text/intro.md', about: { type: 'spot', osm: 'way/1' }, tags: ['History'] }]);
    expect(where(noPlace, c)).toEqual(expect.arrayContaining(['素材 x: 題材', '素材 x: タグ']));
    expect(where(blankCollection('kamakura-audio-guide', ACCOUNT, 1), c)).toEqual(expect.arrayContaining(['素材']));
  });
});
