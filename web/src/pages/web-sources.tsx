import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import type { Schemas } from '@yorisoi-console/api-types';
import { describe, ifMatch } from '../api';
import { useSession } from '../main';
import { Empty, Status, Time, useLoad } from './common';

// The operator's ledger of the pages the apps' preparer may read, and the exclusion list over them (DES-015).

type Row = Schemas['LedgerRow'];
type Read = Schemas['LedgerRead'];
type Scene = Schemas['Scene'];

const PREFECTURES = [
  '全国', '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
  '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県',
  '和歌山県', '鳥取県', '島根県', '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県', '大分県',
  '宮崎県', '鹿児島県', '沖縄県',
];
const SCENES: [Scene, string][] = [['calendar', '暦'], ['season', '季節'], ['livelihood', '暮らし'], ['events', '催し'], ['spot', 'スポット']];
const CHECK: Record<string, string> = { ok: '確か', review: '要確認', unreadable: '読めない' };
const DECISION: Record<string, string> = { pending: 'まだ', adopted: '採用', edited: '直して採用', unused: '使わない' };
const KIND: Record<string, string> = { national: '全国', prefecture: '都道府県', municipality: '市区町村', tourism: '観光協会', association: '団体' };
// platform docs/policies/web-exclusion.md の種類。
const EXCLUSION_KINDS: [Schemas['ExclusionKind'], string][] = [
  ['aggregator', 'まとめ・アフィリエイト・量産記事'],
  ['ugc', '口コミ・Q&A・掲示板・SNS・個人のブログの集まり'],
  ['misinformation', '誤情報・詐欺'],
  ['adult-gambling-illegal', '成人・賭け事・違法'],
  ['incident-gossip', '事件・事故・ゴシップが中心'],
  ['ai-generated', 'AI で作った記事の量産'],
  ['repeated-errors', '知らせで誤りが続いた'],
  ['unsuitable-page', '話に向かないページ（入札・採用・手続き・議事録など）'],
  ['opt-out', '読まないでほしいという申し立て'],
];

const prefName = (pp: string) => PREFECTURES[Number(pp)] ?? pp;

export function OperatorLedger() {
  const { pp } = useParams();
  return pp ? <LedgerPrefecture pp={pp} /> : <LedgerList />;
}

function LedgerList() {
  const { api } = useSession();
  const list = useLoad(async () => (await api.GET('/api/admin/ledger')).data, [api]);
  return (
    <section>
      <h1>出どころの台帳</h1>
      <p className="muted">アプリの準備役が読んでよいページの一覧です（DES-015）。年に 1 回、タイルのバッチが市区町村・都道府県の候補を作ります。都道府県ごとに候補を取り込み、行を決めて公開すると、アプリに届きます。</p>
      <Status error={list.error} loading={list.loading} />
      <table>
        <thead><tr><th>都道府県</th><th>行</th><th>確か・要確認・読めない</th><th>決めた・まだ</th><th>候補が変わった</th><th>版</th><th>公開</th></tr></thead>
        <tbody>
          {list.data?.items.map((p) => (
            <tr key={p.prefecture}>
              <td><Link to={`/ledger/${p.prefecture}`}>{prefName(p.prefecture)}</Link></td>
              <td>{p.rows}</td>
              <td>{p.ok}・{p.review}・{p.unreadable}</td>
              <td>{p.decided}・{p.pending}</td>
              <td>{p.changed > 0 ? <span className="badge">{p.changed}</span> : ''}</td>
              <td>{p.version || ''}</td>
              <td><Time value={p.publishedAt} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function LedgerPrefecture({ pp }: { pp: string }) {
  const { api } = useSession();
  const path = { pp };
  const ledger = useLoad(async () => (await api.GET('/api/admin/ledger/{pp}', { params: { path } })).data, [api, pp]);
  const [open, setOpen] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const act = (run: () => Promise<string>) => async () => {
    setError(undefined);
    setMessage(undefined);
    try {
      setMessage(await run());
      ledger.reload();
    } catch (err) {
      setError(describe(err));
    }
  };
  const rows = ledger.data?.items ?? [];
  const pending = rows.filter((r) => r.decision === 'pending').length;
  return (
    <section>
      <p><Link to="/ledger">← 都道府県の一覧</Link></p>
      <h1>出どころの台帳: {prefName(pp)}</h1>
      <p className="muted small">版 {ledger.data?.version ?? 0}{ledger.data?.publishedAt && <>・公開 <Time value={ledger.data.publishedAt} /></>}・行 {rows.length}（まだ {pending}）</p>
      <div className="actions">
        {pp !== '00' && <button onClick={act(async () => {
          const r = (await api.POST('/api/admin/ledger/{pp}/import', { params: { path } })).data!;
          return `取り込みました: 新しい行 ${r.added}・候補を入れ替えた行 ${r.replaced}・決めた行で候補が変わった ${r.changed}`;
        })}>候補を取り込む</button>}
        <button onClick={act(async () => `まとめて採用しました: ${(await api.POST('/api/admin/ledger/{pp}/adopt-checked', { params: { path } })).data!.adopted} 行`)}>確かな行をまとめて採用</button>
        <button onClick={act(async () => {
          const r = (await api.POST('/api/admin/ledger/{pp}/publish', { params: { path } })).data!;
          return `公開しました: 版 ${r.version}・${r.sources} 行`;
        })}>公開</button>
      </div>
      <p className="muted small">まとめて採用するのは、まだ決めていない行のうち、候補の確認が「確か」で読むものがあり、除外に当たらず、候補が変わっていない行だけです。公開すると、採用した行だけがアプリに届きます。</p>
      {message && <p role="status">{message}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <Status error={ledger.error} loading={ledger.loading} />
      {rows.length === 0 && !ledger.loading && <Empty>行がありません。{pp === '00' ? '下から全国の行を足します。' : '「候補を取り込む」で候補を入れます。'}</Empty>}
      <table>
        <thead><tr><th>名前</th><th>種類</th><th>候補の確認</th><th>読むもの</th><th>決定</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td><button className="link" onClick={() => setOpen(open === r.id ? undefined : r.id)}>{r.name}</button> <code className="small">{r.id}</code></td>
              <td>{KIND[r.kind] ?? r.kind}</td>
              <td>
                {r.candidate ? CHECK[r.candidate.check] : '手で足した'}
                {r.candidate?.why.map((w) => <div key={w} className="muted small">{w}</div>)}
                {r.candidateChanged && <div><span className="badge">候補が変わった</span></div>}
              </td>
              <td>{r.reads.map((x) => <div key={x.url} className="small">{x.form === 'feed' ? 'RSS' : '一覧'} {x.title} <span className="muted">{x.url}</span></div>)}</td>
              <td>{DECISION[r.decision]}{r.decidedAt && <div className="muted small"><Time value={r.decidedAt} /></div>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && rows.find((r) => r.id === open) && <RowEditor key={open} pp={pp} row={rows.find((r) => r.id === open)!} onDone={() => { setOpen(undefined); ledger.reload(); }} />}
      {(pp === '00' || rows.length > 0) && <AddRow pp={pp} onDone={ledger.reload} />}
    </section>
  );
}

function ReadsInput({ reads, onChange }: { reads: Read[]; onChange: (r: Read[]) => void }) {
  const set = (i: number, r: Partial<Read>) => onChange(reads.map((x, j) => (j === i ? { ...x, ...r } : x)));
  return (
    <fieldset>
      <legend>読むもの（5 つまで。公式サイトと同じサイトのページ）</legend>
      {reads.map((r, i) => (
        <div key={i} className="row">
          <select value={r.form} onChange={(e) => set(i, { form: e.target.value as Read['form'] })}><option value="feed">RSS・Atom</option><option value="list">一覧のページ</option></select>
          <input required placeholder="https://" value={r.url} onChange={(e) => set(i, { url: e.target.value.trim() })} />
          <input placeholder="題名（40 字まで）" maxLength={40} value={r.title ?? ''} onChange={(e) => set(i, { title: e.target.value })} />
          <button type="button" className="link" onClick={() => onChange(reads.filter((_, j) => j !== i))}>外す</button>
        </div>
      ))}
      {reads.length < 5 && <button type="button" className="link" onClick={() => onChange([...reads, { url: '', form: 'feed' }])}>読むものを足す</button>}
    </fieldset>
  );
}

function ScenesInput({ scenes, onChange }: { scenes: Scene[]; onChange: (s: Scene[]) => void }) {
  return (
    <fieldset>
      <legend>場面</legend>
      {SCENES.map(([s, label]) => (
        <label key={s} className="check">
          <input type="checkbox" checked={scenes.includes(s)} onChange={(e) => onChange(e.target.checked ? [...scenes, s] : scenes.filter((x) => x !== s))} />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

function RowEditor({ pp, row, onDone }: { pp: string; row: Row; onDone: () => void }) {
  const { api } = useSession();
  const [name, setName] = useState(row.name);
  const [reads, setReads] = useState<Read[]>(row.reads.length > 0 ? row.reads : row.candidate?.reads ?? []);
  const [scenes, setScenes] = useState<Scene[]>(row.scenes);
  const [status, setStatus] = useState(row.status);
  const [error, setError] = useState<string>();
  const decide = async (decision: 'adopted' | 'edited' | 'unused') => {
    setError(undefined);
    try {
      await api.PUT('/api/admin/ledger/{pp}/rows/{id}', {
        params: { path: { pp, id: row.id }, header: ifMatch(row.rev) },
        body: decision === 'edited' ? { decision, name, reads, scenes, status } : { decision },
      });
      onDone();
    } catch (err) {
      setError(describe(err));
    }
  };
  const c = row.candidate;
  return (
    <form className="action wide" onSubmit={(e: FormEvent) => { e.preventDefault(); void decide('edited'); }}>
      <h2>{row.name}</h2>
      {c && (
        <div className="small">
          <div>公式サイト: {c.site ? <a href={c.site} target="_blank" rel="noreferrer">{c.site}</a> : 'なし'}{c.wikidata && <> （<a href={`https://www.wikidata.org/wiki/${c.wikidata}`} target="_blank" rel="noreferrer">Wikidata {c.wikidata}</a>）</>}</div>
          {c.title && <div>トップの題名: {c.title}</div>}
          <div>確認: {CHECK[c.check]}{c.why.length > 0 && `（${c.why.join('・')}）`}</div>
          {row.candidateChanged && <div>新しい候補の読むもの: {c.reads.map((x) => x.url).join('、') || 'なし'}</div>}
        </div>
      )}
      <label>名前（40 字まで）<input maxLength={40} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <ReadsInput reads={reads} onChange={setReads} />
      <ScenesInput scenes={scenes} onChange={setScenes} />
      <label>状態
        <select value={status} onChange={(e) => setStatus(e.target.value as Row['status'])}><option value="ok">読める</option><option value="unreadable">読めない（機械の読み取りを拒む・接続できない）</option></select>
      </label>
      <div className="actions">
        <button type="button" onClick={() => void decide('adopted')}>候補のまま採用</button>
        <button>直して採用</button>
        <button type="button" onClick={() => void decide('unused')}>使わない</button>
        <button type="button" className="link" onClick={onDone}>閉じる</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

function AddRow({ pp, onDone }: { pp: string; onDone: () => void }) {
  const { api } = useSession();
  const national = pp === '00';
  const [kind, setKind] = useState<'national' | 'tourism' | 'association'>(national ? 'national' : 'tourism');
  const [name, setName] = useState('');
  const [level, setLevel] = useState<'national' | 'prefecture' | 'municipality'>(national ? 'national' : 'prefecture');
  const [code, setCode] = useState('');
  const [reads, setReads] = useState<Read[]>([{ url: '', form: 'list' }]);
  const [scenes, setScenes] = useState<Scene[]>(['livelihood', 'events']);
  const [error, setError] = useState<string>();
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    try {
      await api.POST('/api/admin/ledger/{pp}/rows', {
        params: { path: { pp } },
        body: { kind, name, scope: level === 'municipality' ? { level, code } : { level }, reads, scenes },
      });
      setName('');
      setReads([{ url: '', form: 'list' }]);
      onDone();
    } catch (err) {
      setError(describe(err));
    }
  };
  return (
    <form className="action wide" onSubmit={(e) => void add(e)}>
      <h2>行を手で足す</h2>
      <p className="muted small">国の機関・観光協会・団体など、タイルのバッチが作らない行です。全国の行は「全国」に足します。</p>
      <label>種類
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          {national ? <option value="national">全国（国の機関など）</option> : <><option value="tourism">観光協会</option><option value="association">団体</option></>}
        </select>
      </label>
      <label>名前（40 字まで）<input required maxLength={40} value={name} onChange={(e) => setName(e.target.value)} /></label>
      {!national && (
        <label>範囲
          <select value={level} onChange={(e) => setLevel(e.target.value as typeof level)}><option value="prefecture">この都道府県</option><option value="municipality">市区町村</option></select>
        </label>
      )}
      {level === 'municipality' && <label>団体コード（6 桁）<input required pattern="[0-9]{6}" value={code} onChange={(e) => setCode(e.target.value.trim())} /></label>}
      <ReadsInput reads={reads} onChange={setReads} />
      <ScenesInput scenes={scenes} onChange={setScenes} />
      <button>足す</button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

// ---- the exclusion list ----

export function OperatorExclusion() {
  const { api } = useSession();
  const list = useLoad(async () => (await api.GET('/api/admin/web-exclusion')).data, [api]);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const act = (run: () => Promise<string>) => async () => {
    setError(undefined);
    setMessage(undefined);
    try {
      setMessage(await run());
      list.reload();
    } catch (err) {
      setError(describe(err));
    }
  };
  const kindLabel = Object.fromEntries(EXCLUSION_KINDS);
  return (
    <section>
      <h1>除外リスト</h1>
      <p className="muted">台帳・チャンネルの出どころ・たどったリンクのどれにも、どのチャンネルでもかかります（platform ADR-AGENT A-24）。足す・外すは「公開」を押すまでアプリに届きません。理由ときっかけは配りません。</p>
      <p className="muted small">版 {list.data?.version ?? 0}{list.data?.publishedAt && <>・公開 <Time value={list.data.publishedAt} /></>}</p>
      <div className="actions">
        <button onClick={act(async () => {
          const r = (await api.POST('/api/admin/web-exclusion/publish')).data!;
          return `公開しました: 版 ${r.version}・${r.entries} 行`;
        })}>公開</button>
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <Status error={list.error} loading={list.loading} />
      {list.data?.items.length === 0 && <Empty>行はありません。{list.data.version === 0 && '最初の版（空）を一度公開してください。公開するまで、アプリは台帳の URL しか読みません。'}</Empty>}
      <table>
        <thead><tr><th>範囲</th><th>種類</th><th>理由・きっかけ</th><th>日付</th><th></th></tr></thead>
        <tbody>
          {list.data?.items.map((e) => (
            <tr key={e.entryId}>
              <td><code>{e.match.domain ?? e.match.prefix}</code>{e.match.domain && <span className="muted small">（下位のドメインも）</span>}</td>
              <td>{kindLabel[e.kind] ?? e.kind}</td>
              <td>{e.reason}{e.trigger && <div className="muted small">{e.trigger}</div>}</td>
              <td>{e.addedAt}</td>
              <td><button className="link" onClick={act(async () => {
                await api.DELETE('/api/admin/web-exclusion/entries/{entryId}', { params: { path: { entryId: e.entryId } } });
                return '外しました（公開するとアプリに届きます）';
              })}>外す</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <AddExclusion onDone={(m) => { setMessage(m); list.reload(); }} />
    </section>
  );
}

function AddExclusion({ onDone }: { onDone: (message: string) => void }) {
  const { api } = useSession();
  const [form, setForm] = useState<'domain' | 'prefix'>('domain');
  const [value, setValue] = useState('');
  const [kind, setKind] = useState<Schemas['ExclusionKind']>('aggregator');
  const [reason, setReason] = useState('');
  const [trigger, setTrigger] = useState('');
  const [hits, setHits] = useState<Schemas['LedgerHit'][]>();
  const [error, setError] = useState<string>();
  const match = form === 'domain' ? { domain: value } : { prefix: value };
  const run = async (how: 'add' | 'now' | 'opt-out') => {
    setError(undefined);
    try {
      if (how === 'opt-out') {
        const r = (await api.POST('/api/admin/web-exclusion/opt-out', { body: { match, reason, trigger } })).data!;
        onDone(`申し立てを受けました: 台帳の ${r.unused.length} 行を使わないにし、除外リスト（版 ${r.exclusion.version}）と ${r.ledgers.length} つの都道府県を公開しました`);
      } else {
        const r = (await api.POST('/api/admin/web-exclusion/entries', { body: { match, kind, reason, trigger, publish: how === 'now' } })).data!;
        onDone(r.published ? `足して公開しました: 版 ${r.published.version}` : '足しました（公開するとアプリに届きます）');
      }
      setValue('');
      setReason('');
      setTrigger('');
      setHits(undefined);
    } catch (err) {
      setError(describe(err));
    }
  };
  const preview = async () => {
    setError(undefined);
    try {
      setHits((await api.POST('/api/admin/web-exclusion/preview', { body: { match } })).data!.hits);
    } catch (err) {
      setError(describe(err));
    }
  };
  return (
    <form className="action wide" onSubmit={(e: FormEvent) => { e.preventDefault(); void run('add'); }}>
      <h2>除外を足す</h2>
      <label>範囲
        <select value={form} onChange={(e) => setForm(e.target.value as typeof form)}><option value="domain">ドメイン（下位のドメインも）</option><option value="prefix">URL の前方一致</option></select>
      </label>
      <label>{form === 'domain' ? 'ドメイン（例: matome.example.com）' : 'URL（例: https://www.city.example.lg.jp/nyusatsu/）'}
        <input required value={value} onChange={(e) => { setValue(e.target.value.trim()); setHits(undefined); }} />
      </label>
      <div><button type="button" className="link" onClick={() => void preview()}>当たる台帳の行を見る</button>
        {hits && <span className="small">{hits.length === 0 ? ' 当たる行はありません' : ` ${hits.length} 行に当たります: ${hits.slice(0, 10).map((h) => `${prefName(h.prefecture)} ${h.id}`).join('、')}`}</span>}
      </div>
      <label>種類
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>{EXCLUSION_KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select>
      </label>
      <label>理由（500 字まで。配りません）<input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <label>きっかけ（知らせ・チャンネルの skip・開発者の記録など。配りません）<input maxLength={200} value={trigger} onChange={(e) => setTrigger(e.target.value)} /></label>
      <div className="actions">
        <button>足す</button>
        <button type="button" onClick={() => void run('now')}>足してすぐ公開（急ぎ）</button>
        <button type="button" onClick={() => void run('opt-out')}>読まないでほしいという申し立てとして受ける</button>
      </div>
      <p className="muted small">急ぎは、詐欺・違法、危ない場所へ誘う手がかり、サイトの乗っ取りです。申し立ては、当たる台帳の行を「使わない」にし、種類「読まないでほしいという申し立て」で足して、除外リストと当たった都道府県の台帳をすぐ公開します。</p>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
