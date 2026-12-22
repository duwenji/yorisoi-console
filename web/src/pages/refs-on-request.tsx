import { useState } from 'react';
import { describe } from '../api';
import { useSession } from '../main';
import { Empty, Status, useLoad } from './common';

// The ties of spots to Wikipedia articles the relay made by place, for the operator to read and take out
// (platform REQ-SPOT-REFERENCES F-37, R-5).

type Filter = 'found' | 'none' | 'removed' | 'all';

const FILTERS: [Filter, string][] = [['found', '結び付けた'], ['none', '結び付けなかった'], ['removed', '消した'], ['all', 'すべて']];
const WHY: Record<string, string> = {
  no_article: '名前の合う記事が 300 m 以内にない',
  two_articles: '名前の合う記事が 2 つ以上',
  disambiguation: '曖昧さ回避のページ',
  no_item: '記事に Wikidata の項目がない',
  not_a_place: '項目が場所でない種類（人・会社・市など）',
  another_sort: 'スポットと種類が食い違う',
  no_text: '記事から文が取れない',
};

export function OperatorRefsOnRequest() {
  const { api } = useSession();
  const [filter, setFilter] = useState<Filter>('found');
  const list = useLoad(async () => (await api.GET('/api/admin/refs-on-request', { params: { query: { status: filter } } })).data, [api, filter]);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const remove = (tile: string, spot: string, name: string) => async () => {
    if (!window.confirm(`「${name}」の結び付きを消します。参考の文章の層から文を除き、このスポットには結び付け直しません。`)) return;
    setError(undefined);
    setMessage(undefined);
    try {
      const [kind, osmId] = spot.split('/') as ['node' | 'way' | 'relation', string];
      await api.DELETE('/api/admin/refs-on-request/{tile}/{kind}/{osmId}', { params: { path: { tile, kind, osmId } } });
      setMessage(`「${name}」の結び付きを消しました`);
      list.reload();
    } catch (err) {
      setError(describe(err));
    }
  };
  const counts = list.data?.counts ?? {};
  return (
    <section>
      <h1>位置で結び付けた記事</h1>
      <p className="muted">アプリの要求をきっかけに、中継が記事名のないスポットを位置で調べて Wikipedia の記事に結び付けたものです（300 m 以内・名前の一致・Wikidata の種類の確かめ）。同じ名前の別のもの（よその町の同じ名前の公園・橋など）なら消してください。消すと参考の文章の層から文を除き、そのスポットには結び付け直しません。本番で調べ始めるのは、開発用の結び付きを読んでからです（REQ-SPOT-REFERENCES R-5）。</p>
      <div className="actions">
        {FILTERS.map(([f, label]) => (
          <button key={f} className={f === filter ? '' : 'link'} onClick={() => setFilter(f)}>
            {label}{f !== 'all' && ` ${counts[f] ?? 0}`}
          </button>
        ))}
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <Status error={list.error} loading={list.loading} />
      {list.data?.items.length === 0 && <Empty>ありません。</Empty>}
      <table>
        <thead><tr><th>スポット</th><th>記事</th><th>距離</th><th>記事の種類</th><th>状態</th><th>調べた日</th><th></th></tr></thead>
        <tbody>
          {list.data?.items.map((r) => (
            <tr key={`${r.tile}/${r.spot}`}>
              <td>{r.name}<div className="muted small"><a href={`https://www.openstreetmap.org/${r.spot}`} target="_blank" rel="noreferrer">{r.spot}</a></div></td>
              <td>{r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.title}</a> : '—'}</td>
              <td>{r.meters !== undefined ? `${r.meters} m` : '—'}</td>
              <td>{r.kinds?.join('・') || '—'}</td>
              <td>{r.status === 'found' ? '結び付けた' : r.status === 'removed' ? `消した（${r.removedAt ?? ''}）` : (WHY[r.why ?? ''] ?? r.why ?? '結び付けなかった')}</td>
              <td>{r.at}</td>
              <td>{r.status === 'found' && <button className="link" onClick={remove(r.tile, r.spot, r.name ?? r.spot)}>消す</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
