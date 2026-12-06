import { VOCABULARY as V } from './editor-vocabulary';
import { Choices, TextField, type Edit } from './editor-fields';
import { getIn, withManifest, type Draft, type Json } from '../../editor/draft';

// platform AGENT A-6・A-52: the preparer's `agent` of channel.json (API-CHANNEL-PACKAGE「準備役」). Values left as
// the defaults aren't written: `web` on, every scene, no paths, sources, skip or topics.

const SCENES = Object.keys(V.agentScenes);
const KINDS = Object.keys(V.agentSourceKinds);
const L = V.agentLimits;

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const lines = (v: string) => v.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

type Source = { name: string; urls: string[]; scenes: string[] };
const sourcesOf = (a: Json): Source[] =>
  (Array.isArray(a.sources) ? (a.sources as Json[]) : []).map((s) => ({ name: typeof s.name === 'string' ? s.name : '', urls: strs(s.urls), scenes: strs(s.scenes) }));

export function ChannelAgent({ d, edit }: { d: Draft; edit: Edit }) {
  const a = (getIn(d.manifest, ['agent']) ?? {}) as Json;
  const plan = a.mode === 'plan';
  const scenes = a.scenes === undefined ? SCENES : strs(a.scenes);
  const skip = strs(a.skip);
  const sources = sourcesOf(a);

  /** Writes [patch] over `agent`; a key set to undefined is left out, and an agent with nothing in it goes. */
  const set = (patch: Json) => {
    const next = Object.fromEntries(Object.entries({ ...a, ...patch }).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)));
    edit(withManifest(d, ['agent'], Object.keys(next).length ? next : undefined));
  };
  const setSources = (next: Source[]) => set({ sources: next });

  return (
    <div className="form-grid">
      <p className="small muted">
        準備役は、散歩・走行を始めたときや市区町村が変わったときに、その日の暦・季節の観測・催しなどを調べて話の筋を作ります。
        アプリのチャンネルの説明に「その場で調べて話します」（ページを読むなら「自治体などのウェブのページも読みます」も）と出ます。
        話す頻度が「控えめ」、または雑談とスポットの解説をどちらも話さないチャンネルでは準備しません。
      </p>
      <label className="check">
        <input type="checkbox" checked={plan} onChange={(e) => set({ mode: e.target.checked ? 'plan' : undefined })} />
        準備役を使う（<code>mode: plan</code>）
      </label>
      <fieldset disabled={!plan}>
        <label className="check">
          <input type="checkbox" checked={a.web !== 'off'} onChange={(e) => set({ web: e.target.checked ? undefined : 'off' })} />
          ウェブのページを読む（運営の台帳とこのチャンネルの出どころ）
        </label>
        <Choices label="調べてよい場面（すべて選べば書きません）" options={SCENES} labels={V.agentScenes} value={scenes}
          onChange={(v) => set({ scenes: v.length === SCENES.length ? undefined : v })} />
        <TextField label={`目指す筋の型（1 行に 1 つ。場面を > でつなぎ 2〜4 個、${L.paths} 行まで。spot・story は入れない。空なら準備役が選ぶ）`} rows={3}
          placeholder="calendar>season&#10;calendar>livelihood>events" value={strs(a.paths).join('\n')} onChange={(v) => set({ paths: lines(v) })} />
        <TextField label={`このチャンネルならではの話題（1 行に 1 つ、${L.topics} 個まで・各 ${L.topic} 字まで）`} rows={2}
          value={strs(a.topics).join('\n')} onChange={(v) => set({ topics: lines(v) })} />
        <fieldset>
          <legend>このチャンネルの出どころ（{L.sources} 個まで。チャンネル提供者自身のサイトか公の出どころのページだけ。運営の除外リストに当たるページは審査で拒みます）</legend>
          {sources.map((s, i) => {
            const put = (patch: Partial<Source>) => setSources(sources.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <div key={i} className="card">
                <TextField label="名前" max={L.sourceName} value={s.name} onChange={(v) => put({ name: v })} />
                <TextField label={`URL（https://、1 行に 1 つ、${L.sourceUrls} 個まで）`} rows={2} value={s.urls.join('\n')} onChange={(v) => put({ urls: lines(v) })} />
                <Choices label="使う場面" options={SCENES} labels={V.agentScenes} value={s.scenes} onChange={(v) => put({ scenes: v })} />
                <button type="button" className="link" onClick={() => setSources(sources.filter((_, j) => j !== i))}>この出どころを外す</button>
              </div>
            );
          })}
          {sources.length < L.sources && (
            <button type="button" onClick={() => setSources([...sources, { name: '', urls: [], scenes: [] }])}>出どころを足す</button>
          )}
        </fieldset>
        <Choices label="使わない運営の台帳の種類" options={KINDS} labels={V.agentSourceKinds} value={skip.filter((x) => KINDS.includes(x))}
          onChange={(v) => set({ skip: [...v, ...skip.filter((x) => !KINDS.includes(x))] })} />
        <TextField label="読まないドメインと URL（1 行に 1 つ。ドメインはその下も含む。種類と合わせて 20 個まで）" rows={3}
          placeholder="matome.example.com&#10;https://www.city.example.lg.jp/nyusatsu/" value={skip.filter((x) => !KINDS.includes(x)).join('\n')}
          onChange={(v) => set({ skip: [...skip.filter((x) => KINDS.includes(x)), ...lines(v)] })} />
      </fieldset>
    </div>
  );
}
