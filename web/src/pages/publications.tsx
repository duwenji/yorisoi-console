import { useState } from 'react';
import type { Schemas } from '@yorisoi-console/api-types';
import { useSession } from '../main';
import { Empty, ReasonForm, Status, Time, useLoad } from './common';
import { PublicationChanges, TRIGGERS } from './labels';

export function PublicationsPage() {
  const { api } = useSession();
  const [pages, setPages] = useState<Schemas['Publication'][][]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const first = useLoad(async () => {
    const data = (await api.GET('/api/admin/publications', { params: { query: { limit: 20 } } })).data;
    setPages(data ? [data.items] : []);
    setCursor(data?.nextCursor ?? null);
    return data;
  }, [api]);
  const more = async () => {
    const data = (await api.GET('/api/admin/publications', { params: { query: { limit: 20, cursor: cursor ?? undefined } } })).data;
    if (data) {
      setPages((p) => [...p, data.items]);
      setCursor(data.nextCursor ?? null);
    }
  };
  const rows = pages.flat();

  return (
    <section>
      <h1>公開</h1>
      <p>リストは承認・取り下げ・鍵セットの登録のたびと、毎日 03:00 に作り直されます。</p>
      <ReasonForm
        label="今すぐ作り直す"
        submit={async (reason) => {
          await api.POST('/api/admin/publications', { body: { reason } });
          window.setTimeout(first.reload, 3000);
        }}
      />
      <h2>履歴</h2>
      <Status error={first.error} loading={first.loading} />
      {rows.length === 0 && !first.loading && <Empty>まだ公開していません。</Empty>}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr><th>seq</th><th>公開</th><th>きっかけ</th><th>変わったもの</th><th>載せた数</th><th>期限</th><th>署名鍵・SHA-256</th></tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.seq}>
                <td>{p.seq}</td>
                <td><Time value={p.issuedAt} /></td>
                <td>{TRIGGERS[p.trigger] ?? p.trigger}</td>
                <td><PublicationChanges changes={p.changes} /></td>
                <td>
                  チャンネル {p.channelCount}、素材集 {p.collectionCount ?? '—'}
                  <div className="muted small">取り下げの知らせ {p.revokedCount + (p.revokedCollectionCount ?? 0)}</div>
                </td>
                <td><Time value={p.expiresAt} /></td>
                <td><code>{p.keyId}</code><div className="small"><code title={p.sha256}>{p.sha256.slice(0, 12)}…</code></div></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {cursor && <button onClick={() => void more()}>さらに読み込む</button>}
    </section>
  );
}
