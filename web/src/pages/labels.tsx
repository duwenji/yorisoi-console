import { Link } from 'react-router';
import type { Schemas } from '@yorisoi-console/api-types';

// How the operator's pages name what the API gives as codes and ids.

export const TRIGGERS: Record<Schemas['Publication']['trigger'], string> = {
  approve: '承認', revoke: '取り下げ', transfer: '鍵の移し替え', keyset: '鍵セット', daily: '毎日', manual: '手動',
};

export const SIGNING_KEY_STATUS: Record<string, string> = { registered: '登録のみ', active: '使用中', retiring: '鍵セットの外', revoked: '失効' };

/** A channel's or a collection's own status; whether it is listed is another matter. */
export const ENTRY_STATUS: Record<string, string> = { active: '有効', revoked: '取り下げ' };

export const KIND: Record<'channel' | 'collection', string> = { channel: 'チャンネル', collection: '素材集' };

/** The audit log's actions (DM-001 AUDIT). One not here shows as its code. */
const ACTIONS: Record<string, string> = {
  'publisher.register': '提供者の登録', 'publisher.update': '提供者の情報の変更', 'publisher.role.producer': '素材提供者として開始',
  'publisher.suspend': '提供者の停止', 'publisher.resume': '提供者の停止を解除', 'publisher.leave': '退会の申し出', 'publisher.delete': '退会',
  'limits.update': '上限の変更', 'key.bind': '鍵の紐づけ',
  'channel.register': 'チャンネルの登録', 'channel.revoke': 'チャンネルの取り下げ',
  'collection.register': '素材集の登録', 'collection.revoke': '素材集の取り下げ',
  'submission.create': '申請', 'submission.validate': '機械の確認', 'submission.withdraw': '申請の取り消し', 'submission.start': '審査の開始', 'submission.release': '審査を戻す',
  'submission.approve': '承認', 'submission.return': '差し戻し', 'submission.reject': '却下',
  'collection.submission.create': '素材集の申請', 'collection.submission.withdraw': '素材集の申請の取り消し',
  'collection.submission.start': '素材集の審査の開始', 'collection.submission.release': '素材集の審査を戻す',
  'collection.submission.approve': '素材集の承認', 'collection.submission.return': '素材集の差し戻し', 'collection.submission.reject': '素材集の却下',
  'ticket.issue': '試用チケットの発行',
  'transfer.request': '鍵の移し替えの申し出', 'transfer.cancel': '鍵の移し替えの取り消し', 'transfer.approving': '鍵の移し替えの承認の開始',
  'transfer.approve': '鍵の移し替えの承認', 'transfer.reject': '鍵の移し替えを認めない',
  'signing-key.register': '署名鍵の登録', 'keyset.register': '鍵セットの登録', 'publication.request': '手動の公開',
  'studio.apply': 'スタジオの利用の申し込み', 'studio.approve': 'スタジオの利用を認める', 'studio.decline': 'スタジオの利用を認めない',
  'studio.rename.apply': 'スタジオの出す名前の変更の申し込み', 'studio.rename.approve': 'スタジオの出す名前の変更を認める', 'studio.rename.decline': 'スタジオの出す名前の変更を認めない',
  'studio.suspend': 'スタジオの利用の停止', 'studio.resume': 'スタジオの利用の再開', 'studio.revoke': 'スタジオの利用の取り消し',
  'studio.create': 'スタジオの作成', 'studio.submit': 'スタジオの提出', 'studio.stop': 'スタジオの停止', 'studio.appeal': 'スタジオの異議の申し立て',
  'studio.publish': 'スタジオの公開', 'studio.reject': 'スタジオの公開を認めない', 'studio.restore': '報告されたスタジオを戻す', 'studio.remove': '報告されたスタジオを消す',
  'studio.area.close': '区域を閉じる', 'studio.area.open': '区域を開ける',
  'note.restore': '報告された一言を戻す', 'note.remove': '報告された一言を消す', 'note.unban': '端末の停止を解除',
  'ledger.import': '台帳の候補の取り込み', 'ledger.add': '台帳の行の追加', 'ledger.adopted': '台帳の行を採用', 'ledger.edited': '台帳の行を直して採用',
  'ledger.unused': '台帳の行を使わない', 'ledger.publish': '台帳の公開',
  'exclusion.add': '除外リストに追加', 'exclusion.remove': '除外リストから外す', 'exclusion.publish': '除外リストの公開',
  'refs.remove': '記事の結び付けを消す',
  'notification.sent': 'メールの送信', 'notification.failed': 'メールの送信の失敗', 'notification.bounced': 'メールが届かない', 'notification.complained': '迷惑メールの報告',
};
export const actionLabel = (action: string) => ACTIONS[action];

/** The kinds of target an audit entry names by `{kind}#{id}`, and the page of each that has one. */
const TARGETS: Record<string, { label: string; to?: (id: string) => string }> = {
  PUB: { label: '提供者', to: (id) => `/publishers/${id}` },
  CH: { label: KIND.channel, to: (id) => `/channels/${id}` },
  COL: { label: KIND.collection, to: (id) => `/collections/${id}` },
  SIGNKEY: { label: '署名鍵' }, KEYSET: { label: '鍵セット' }, PUBLICATION: { label: '公開' },
  LEDGER: { label: '台帳' }, EXCLUSION: { label: '除外リスト' }, REFS: { label: '記事の結び付け' },
  STUDIO: { label: 'スタジオ' }, NOTE: { label: '一言' }, AREA: { label: '区域' },
};

export function AuditTarget({ target, name }: { target: string; name?: string | undefined }) {
  const [kind = '', ...rest] = target.split('#');
  const id = rest.join('#');
  const known = TARGETS[kind];
  if (!known) return <code>{target}</code>;
  return (
    <>
      <span className="tag">{known.label}</span>{' '}
      {id && (known.to ? <Link to={known.to(id)}>{name ?? <code>{id}</code>}</Link> : (name ?? <code>{id}</code>))}
      {name && <div className="muted small"><code>{id}</code></div>}
    </>
  );
}

const CHANGE: Record<Schemas['PublicationChange']['change'], string> = {
  added: '追加', updated: '更新', edited: '情報の変更', revoked: '取り下げ', removed: 'リストから外れた',
};

/** What a publication changed: the kind, the name and the version of each channel and collection. */
export function PublicationChanges({ changes }: { changes: Schemas['PublicationChange'][] | undefined }) {
  if (!changes) return <span className="muted">（記録を読めません）</span>;
  if (changes.length === 0) return <span className="muted">変わりなし</span>;
  const line = (c: Schemas['PublicationChange']) => (
    <li key={`${c.kind}:${c.id}`}>
      <span className="tag">{KIND[c.kind]}</span>{' '}
      <Link to={`/${c.kind === 'channel' ? 'channels' : 'collections'}/${c.id}`} title={c.id}>{c.name}</Link>{' '}
      版 {c.previousVersion !== undefined && `${c.previousVersion} → `}{c.version}{' '}
      <span className={`tag ${c.change === 'revoked' || c.change === 'removed' ? 'revoked' : c.change === 'edited' ? '' : 'active'}`}>{CHANGE[c.change]}</span>
      {c.reason && <div className="muted small">理由: {c.reason}</div>}
    </li>
  );
  const SHOWN = 5;
  return (
    <>
      <ul className="changes">{changes.slice(0, SHOWN).map(line)}</ul>
      {changes.length > SHOWN && (
        <details>
          <summary>ほか {changes.length - SHOWN} 件</summary>
          <ul className="changes">{changes.slice(SHOWN).map(line)}</ul>
        </details>
      )}
    </>
  );
}
