import { unzipSync } from 'fflate';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { Schemas } from '@yorisoi-console/api-types';
import { describe, ifMatch } from '../api';
import { useSession } from '../main';
import { AI_SERVICES, listModels, reply, type AiService } from '../ai';
import { keptParts } from '../kept-lines';
import { Empty, Status, Time, useLoad } from './common';
import { KIND } from './labels';
import { PreReview, reviewFiles } from './pre-review';
import { EcosystemNote } from './validation';

/** The review policy's items (SanpoGuide docs/channel-review-policy.md), for findings. */
export const ITEMS: [string, string][] = [
  ['1', '1 機械で確かめる項目'],
  ['2.1', '2.1 語り口と内容'],
  ['2.2', '2.2 安全'],
  ['2.3', '2.3 プライバシー'],
  ['2.5', '2.5 AI への指示の書き方'],
  ['2.6', '2.6 素材ときっかけ'],
  ['2.7', '2.7 話させた見本'],
];

const STATE: Record<string, string> = { awaiting_review: '審査待ち', in_review: '審査中', approved: '承認', returned: '差し戻し', rejected: '却下', withdrawn: '取り消し' };

export function ReviewQueuePage() {
  const { api } = useSession();
  const queue = useLoad(async () => (await api.GET('/api/admin/review-queue', { params: { query: { limit: 50 } } })).data, [api]);
  return (
    <section>
      <h1>審査</h1>
      <p className="muted">機械の確認に合格した申請が、古い順に並びます。審査基準: yorisoi-platform の channel-review-policy.md。</p>
      <Status error={queue.error} loading={queue.loading} />
      {queue.data?.items.length === 0 && <Empty>審査待ちの申請はありません。</Empty>}
      {queue.data && queue.data.items.length > 0 && (
        <table>
          <thead>
            <tr><th>種類</th><th>名前</th><th>版</th><th>状態</th><th>審査待ちになった日時</th></tr>
          </thead>
          <tbody>
            {queue.data.items.map((s) => (
              <tr key={s.submissionId}>
                <td><span className="tag">{KIND[s.kind ?? 'channel']}</span></td>
                <td>
                  {s.kind === 'collection'
                    ? <Link to={`/review/collections/${s.collectionId}/${s.submissionId}`}>{s.name} <code>{s.collectionId}</code></Link>
                    : <Link to={`/review/${s.channelId}/${s.submissionId}`}>{s.name} <code>{s.channelId}</code></Link>}
                  {s.kind !== 'collection' && !s.name && <span className="muted small"> まだ承認なし</span>}
                </td>
                <td>{s.version}</td>
                <td><span className={`tag ${s.state}`}>{STATE[s.state] ?? s.state}</span></td>
                <td><Time value={s.submittedAt} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

interface Sample {
  scenarioId: string;
  label: string;
  output: string;
}

export function ReviewPage() {
  const { api } = useSession();
  const { channelId = '', submissionId = '' } = useParams();
  const path = { channelId, submissionId };
  const sub = useLoad(async () => (await api.GET('/api/channels/{channelId}/submissions/{submissionId}', { params: { path } })).data, [api, channelId, submissionId]);
  const channel = useLoad(async () => (await api.GET('/api/channels/{channelId}', { params: { path: { channelId } } })).data, [api, channelId]);
  const reviews = useLoad(async () => (await api.GET('/api/admin/channels/{channelId}/submissions/{submissionId}/reviews', { params: { path } })).data, [api, channelId, submissionId]);
  const [error, setError] = useState<string>();
  // Samples saved on this page, attached to the decision.
  const [samplesIds, setSamplesIds] = useState<string[]>([]);
  const s = sub.data;
  const act = (work: () => Promise<unknown>) => () => {
    setError(undefined);
    work().then(() => { sub.reload(); reviews.reload(); }, (e: unknown) => setError(describe(e)));
  };

  return (
    <section>
      <p><Link to="/review">← 審査の一覧</Link></p>
      <h1>
        チャンネル <code>{channelId}</code> {channel.data?.latestApproved?.name} {s?.version !== undefined && s?.version !== null && `版 ${s.version}`}
      </h1>
      <Status error={sub.error} loading={sub.loading} />
      {error && <p className="error" role="alert">{error}</p>}
      {s && (
        <>
          <dl className="facts">
            <dt>状態</dt>
            <dd><span className={`tag ${s.state}`}>{STATE[s.state] ?? s.state}</span></dd>
            <dt>チャンネル提供者のアカウントID</dt>
            <dd><code>{s.accountId}</code></dd>
            <dt>説明・タグ・地域</dt>
            <dd>{s.description ?? '—'} ／ {(s.tags ?? []).join('、') || '—'} ／ {(s.regions ?? []).join('、') || '—'}</dd>
            <dt>運営への説明</dt>
            <dd>{s.note ?? '—'}</dd>
            <dt>機械の確認</dt>
            <dd>{s.validation?.ok ? `合格（${s.validation.validatorVersion}）` : '—'}</dd>
            <dt>アプリ</dt>
            <dd><EcosystemNote activities={s.activities} genres={s.genres} requires={s.requires} offeredIn={s.offeredIn} /></dd>
            <dt>パッケージ</dt>
            <dd><code title={s.sha256 ?? ''}>{s.sha256?.slice(0, 12)}…</code> {s.size} バイト</dd>
          </dl>
          {s.state === 'awaiting_review' && (
            <button onClick={act(() => api.POST('/api/admin/channels/{channelId}/submissions/{submissionId}/start', { params: { path, header: ifMatch(s.rev) } }))}>審査を始める</button>
          )}
          {s.state === 'in_review' && (
            <button className="link" onClick={act(() => api.POST('/api/admin/channels/{channelId}/submissions/{submissionId}/release', { params: { path, header: ifMatch(s.rev) } }))}>
              審査を戻す（ほかの担当者に任せる）
            </button>
          )}
          <PackageView channelId={channelId} submissionId={submissionId} />
          {s.state === 'in_review' && (
            <PreReview
              kind="channel" who="operator"
              load={async () => {
                const { data } = await api.GET('/api/admin/channels/{channelId}/submissions/{submissionId}/package', { params: { path } });
                if (!data) throw new Error('パッケージを読めませんでした');
                return reviewFiles(new Uint8Array(await (await fetch(data.packageUrl)).arrayBuffer()));
              }}
            />
          )}
          {s.state === 'in_review' && <Samples channelId={channelId} submissionId={submissionId} onSaved={(id) => { setSamplesIds((ids) => [...ids, id]); reviews.reload(); }} />}
          {s.state === 'in_review' && <AgentSamples channelId={channelId} submissionId={submissionId} onSaved={(id) => { setSamplesIds((ids) => [...ids, id]); reviews.reload(); }} />}
          {s.state === 'in_review' && <Decision sub={s} samplesIds={samplesIds} onDone={() => { setSamplesIds([]); sub.reload(); reviews.reload(); }} />}
          {s.decision && (
            <div className="action">
              <h3>判定</h3>
              <p>{s.decision.action === 'approve' ? '承認' : s.decision.action === 'return' ? '差し戻し' : '却下'}（<Time value={s.decision.at} />）{s.decision.message && `: ${s.decision.message}`}</p>
              <ul>{(s.decision.findings ?? []).map((f) => <li key={f.item + f.detail}>{f.item}: {f.detail}</li>)}</ul>
            </div>
          )}
        </>
      )}
      <h2>審査の記録</h2>
      <Status error={reviews.error} loading={reviews.loading} />
      {reviews.data?.items.length === 0 && <Empty>まだ記録はありません。</Empty>}
      <ul className="plain">
        {reviews.data?.items.map((r) => (
          <li key={r.at}>
            <Time value={r.at} /> <code>{r.action}</code> {r.message}
            {(r.findings ?? []).map((f) => <div key={f.item + f.detail} className="small">{f.item}: {f.detail}</div>)}
            {(r.samples ?? []).map((x) => (
              <details key={x.samplesId}>
                <summary>見本（{x.service} {x.model}）</summary>
                {(x.items ?? []).map((i) => <div key={String(i.scenarioId)} className="small"><code>{i.scenarioId}</code> <KeptOutput output={i.output ?? ''} chats={String(i.scenarioId).endsWith('chat-batch') ? 3 : 0} /></div>)}
              </details>
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The package's files and icon, unpacked in the browser from short-lived URLs. */
function PackageView({ channelId, submissionId }: { channelId: string; submissionId: string }) {
  const { api } = useSession();
  const [files, setFiles] = useState<[string, string][]>();
  const [icon, setIcon] = useState<string>();
  const [error, setError] = useState<string>();
  const open = async () => {
    setError(undefined);
    try {
      const { data } = await api.GET('/api/admin/channels/{channelId}/submissions/{submissionId}/package', { params: { path: { channelId, submissionId } } });
      if (!data) return;
      setIcon(data.iconUrl);
      const zip = new Uint8Array(await (await fetch(data.packageUrl)).arrayBuffer());
      const decoder = new TextDecoder();
      setFiles(
        Object.entries(unzipSync(zip))
          .filter(([name]) => !name.endsWith('/'))
          .map(([name, bytes]) => [name, name === 'channel.json' ? JSON.stringify(JSON.parse(decoder.decode(bytes)), null, 2) : decoder.decode(bytes)]),
      );
    } catch (e) {
      setError(describe(e));
    }
  };
  return (
    <div className="action">
      <h3>パッケージの中身</h3>
      {!files && <button onClick={() => void open()}>開く</button>}
      {error && <p className="error">{error}</p>}
      {icon && <img src={icon} alt="チャンネルのアイコン" width={64} height={64} />}
      {files?.map(([name, text]) => (
        <details key={name} open={name === 'channel.json'}>
          <summary><code>{name}</code></summary>
          <pre className="copy">{name === 'signature.json' ? '（チャンネル提供者の署名。機械の確認で検証済み）' : text}</pre>
        </details>
      ))}
    </div>
  );
}

type Scenario = Schemas['SamplePrompts']['scenarios'][number];

/**
 * Has the AI speak the review policy's scenes with the operator's key (審査基準 2.7): the machine review's, or
 * [scenarios] given (the preparer's threads, DES-016 G-9).
 */
function Samples({ channelId, submissionId, onSaved, scenarios, title = '話させた見本（審査基準 2.7）' }: {
  channelId: string; submissionId: string; onSaved: (samplesId: string) => void; scenarios?: Scenario[]; title?: string;
}) {
  const { api } = useSession();
  const [service, setService] = useState<AiService>(AI_SERVICES[0]!);
  // One key per service, in this page's memory only.
  const [keys, setKeys] = useState<Record<string, string>>({});
  const key = keys[service.id] ?? '';
  const [models, setModels] = useState<string[]>();
  const [model, setModel] = useState('');
  const [samples, setSamples] = useState<Sample[]>([]);
  const [progress, setProgress] = useState<string>();
  const [error, setError] = useState<string>();
  const run = async () => {
    setError(undefined);
    setSamples([]);
    try {
      const { data } = scenarios
        ? { data: { scenarios, noRepresentativeApp: undefined } }
        : await api.GET('/api/admin/channels/{channelId}/submissions/{submissionId}/sample-prompts', { params: { path: { channelId, submissionId } } });
      if (!data) return;
      // No representative app for its activities yet (DES-011 N-8): nothing to have the AI speak.
      if (data.noRepresentativeApp?.length) {
        setError(`${data.noRepresentativeApp.join('・')} の代表のアプリがまだないため、見本はありません。語り手の文章（パッケージの prompts）を読んで確かめてください`);
        return;
      }
      const out: Sample[] = [];
      for (const [i, scene] of data.scenarios.entries()) {
        setProgress(`${i + 1} / ${data.scenarios.length}: ${scene.label}`);
        out.push({ scenarioId: scene.id, label: scene.label, output: await reply(service, key, model, scene.system, scene.user) });
        setSamples([...out]);
      }
      setProgress(undefined);
    } catch (e) {
      setProgress(undefined);
      setError(describe(e));
    }
  };
  const save = async () => {
    try {
      const { data } = await api.POST('/api/admin/channels/{channelId}/submissions/{submissionId}/samples', {
        params: { path: { channelId, submissionId } },
        body: { service: service.id, model, items: samples.map(({ scenarioId, output }) => ({ scenarioId, output })) },
      });
      setSamples([]);
      if (data) onSaved(data.samplesId);
    } catch (e) {
      setError(describe(e));
    }
  };
  return (
    <div className="action">
      <h3>{title}</h3>
      <p className="muted">
        あなたの API キーで、ブラウザから直接 AI を呼びます。キーはこのページの中だけに置き、管理システムには送りません。ページを開き直すと消えます。審査基準 2.7 のとおり、2 つのサービスで試してください。
      </p>
      <div className="inline">
        {AI_SERVICES.map((sv) => (
          <label key={sv.id}>
            <input type="radio" checked={service.id === sv.id} onChange={() => { setService(sv); setModels(undefined); setModel(''); setSamples([]); }} /> {sv.label}
          </label>
        ))}
      </div>
      <label>
        {service.label} の API キー
        <input type="password" autoComplete="off" value={key} onChange={(e) => setKeys((k) => ({ ...k, [service.id]: e.target.value }))} />
      </label>
      <button disabled={!key} onClick={() => void listModels(service, key).then((m) => { setModels(m); setModel(m[0] ?? ''); }, (e: unknown) => setError(describe(e)))}>
        モデルを読み込む
      </button>
      {models && (
        <label>
          モデル{' '}
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
      )}
      <button disabled={!key || !model || progress !== undefined} onClick={() => void run()}>見本を作る</button>
      {progress && <p role="status">{progress}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {samples.length > 0 && (
        <>
          <table>
            <thead><tr><th>場面</th><th>AI の返答</th></tr></thead>
            <tbody>{samples.map((x) => <tr key={x.scenarioId}><td>{x.label}</td><td><KeptOutput output={x.output} chats={x.scenarioId.endsWith('chat-batch') ? 3 : 0} /></td></tr>)}</tbody>
          </table>
          <button disabled={progress !== undefined} onClick={() => void save()}>この見本を審査の記録に残す</button>
        </>
      )}
    </div>
  );
}

type AgentRun = Schemas['AgentSampleRun'];
type AgentPlace = NonNullable<AgentRun['result']>['places'][number];

const PLACE_REASON: Record<string, string> = {
  no_municipality: '市区町村の代表点の表にない',
  not_prepared: 'チャンネルの方針で準備しない（agent・talk の設定）',
  no_thread_scenes: '筋の場面がない（spot だけ）',
  failed: '筋ができなかった（AI が型を守らなかった、事実の照らしで落ちた、など）',
  nothing: '筋ができなかった',
};

/** Japan's today as YYYY-MM-DD (the review's day, DES-016 G-2). */
const japanToday = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);

/**
 * The preparer's samples (DES-016): runs the channel's preparer on the sample places and the review's day, shows its
 * threads with their sources, and has the speaker say each step with the operator's key (G-9・G-10).
 */
function AgentSamples({ channelId, submissionId, onSaved }: { channelId: string; submissionId: string; onSaved: (samplesId: string) => void }) {
  const { api } = useSession();
  const path = { channelId, submissionId };
  const prompts = useLoad(async () => (await api.GET('/api/admin/channels/{channelId}/submissions/{submissionId}/sample-prompts', { params: { path } })).data, [api, channelId, submissionId]);
  const runs = useLoad(async () => (await api.GET('/api/admin/channels/{channelId}/submissions/{submissionId}/agent-samples', { params: { path } })).data, [api, channelId, submissionId]);
  const [date, setDate] = useState(japanToday);
  const [error, setError] = useState<string>();
  const running = (runs.data?.items ?? []).some((r) => r.state === 'running');
  // While a run is going, look again every 5 seconds.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => runs.reload(), 5000);
    return () => clearInterval(t);
  }, [running]);
  if (!prompts.data?.agentPlan) return null;
  const start = async () => {
    setError(undefined);
    try {
      await api.POST('/api/admin/channels/{channelId}/submissions/{submissionId}/agent-samples', { params: { path }, body: { date } });
      runs.reload();
    } catch (e) {
      setError(describe(e));
    }
  };
  const latest = runs.data?.items.find((r) => r.state !== 'running');
  return (
    <div className="action">
      <h3>準備役の見本（審査基準 2.7・DES-016）</h3>
      <p className="muted">
        このチャンネルの準備役を、見本の市区町村 3 つ（都市・郊外・いなか）と審査の日で、アプリと同じ部品と運営の AI で動かします。3 か所で 1 分ほどかかります。
        できた筋の各段は、下で話し手に話させられます。
      </p>
      <div className="inline">
        <label>審査の日 <input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <button disabled={running} onClick={() => void start()}>{running ? '作っています…' : '準備役の見本を作る'}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <Status error={runs.error} loading={runs.loading && !runs.data} />
      {latest?.state === 'failed' && <p className="error" role="alert">作れませんでした（<Time value={latest.finishedAt ?? latest.requestedAt} />）: {latest.error}</p>}
      {latest?.state === 'done' && latest.result && (
        <>
          <p className="muted">{latest.result.date} の見本（<Time value={latest.finishedAt ?? latest.requestedAt} />、準備役 {latest.result.models.agent}・手がかり作り {latest.result.models.hints}）</p>
          {latest.result.places.map((place) => <AgentPlaceView key={`${place.activity}-${place.code}`} place={place} />)}
          {latest.result.samplePrompts.scenarios.length > 0 && (
            <Samples
              channelId={channelId} submissionId={submissionId} onSaved={onSaved}
              scenarios={latest.result.samplePrompts.scenarios} title="準備役の筋を話させた見本"
            />
          )}
        </>
      )}
    </div>
  );
}

function AgentPlaceView({ place }: { place: AgentPlace }) {
  const who = `${({ cycle: '自転車', travel: '旅行' } as Record<string, string>)[place.activity] ?? '散歩'}・${place.label}・${place.name ?? place.code}`;
  return (
    <details open={place.outcome === 'ready'}>
      <summary>
        {who}: {place.outcome === 'ready' ? `筋 ${place.threads?.length ?? 0} 本` : `筋なし（${PLACE_REASON[place.reason ?? ''] ?? place.reason}）`}
      </summary>
      {(place.threads ?? []).map((thread, i) => (
        <table key={i}>
          <caption>筋 {i + 1}: {thread.path}</caption>
          <thead><tr><th>段</th><th>話題・つなぎ</th><th>事実と出どころ</th></tr></thead>
          <tbody>
            {thread.steps.map((step, j) => (
              <tr key={j}>
                <td>{j + 1}（{step.scene}）</td>
                <td>{step.topic}{step.bridge && <><br /><span className="muted">つなぎ: {step.bridge}</span></>}</td>
                <td>
                  <ul>
                    {step.facts.filter((f) => f.role === 'fact').map((f, k) => (
                      <li key={k}>
                        {f.text}（{f.url ? <a href={f.url} target="_blank" rel="noreferrer">{f.title ?? f.source ?? f.url}</a> : f.source ?? f.tool}{f.date && `、${f.date}`}）
                      </li>
                    ))}
                  </ul>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
      <p className="muted">
        読める出どころ: {(place.sources ?? []).map((s) => s.name).join('、') || 'なし'}
        {place.record && ` ／ AI ${place.record.calls} 回・道具 ${place.record.toolCalls.join('、') || 'なし'}・${(place.record.ms / 1000).toFixed(1)} 秒`}
        {place.record?.dropped.length ? ` ／ 捨てたもの: ${place.record.dropped.join(' / ')}` : ''}
      </p>
    </details>
  );
}

function Decision({ sub, samplesIds, onDone }: { sub: Schemas['Submission']; samplesIds: string[]; onDone: () => void }) {
  const { api } = useSession();
  const [findings, setFindings] = useState<{ item: string; detail: string }[]>([{ item: '2.1', detail: '' }]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string>();
  const path = { channelId: sub.channelId, submissionId: sub.submissionId };
  const decide = async (action: 'approve' | 'return' | 'reject') => {
    const label = { approve: '承認', return: '差し戻し', reject: '却下' }[action];
    if (!window.confirm(`${label}してよろしいですか？${action === 'approve' ? '\nリストに載り、アプリに届きます。' : ''}`)) return;
    setError(undefined);
    try {
      const filled = findings.filter((f) => f.detail.trim());
      const common = { ...(message ? { message } : {}), ...(samplesIds.length ? { samplesIds } : {}) };
      const params = { path, header: ifMatch(sub.rev) };
      if (action === 'approve') await api.POST('/api/admin/channels/{channelId}/submissions/{submissionId}/approve', { params, body: common });
      else if (action === 'return') await api.POST('/api/admin/channels/{channelId}/submissions/{submissionId}/return', { params, body: { ...common, findings: filled } });
      else await api.POST('/api/admin/channels/{channelId}/submissions/{submissionId}/reject', { params, body: { ...common, findings: filled } });
      onDone();
    } catch (e) {
      setError(describe(e));
    }
  };
  return (
    <div className="action">
      <h3>判定</h3>
      <p className="muted">差し戻し・却下には、審査基準の項目番号つきの理由を 1 つ以上入れます。理由と説明はチャンネル提供者に見せます。{samplesIds.length > 0 && ` 残した見本 ${samplesIds.length} 件を判定に付けます。`}</p>
      {findings.map((f, i) => (
        <div key={i} className="inline">
          <select value={f.item} onChange={(e) => setFindings((all) => all.map((x, j) => (j === i ? { ...x, item: e.target.value } : x)))}>
            {ITEMS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <input placeholder="理由" value={f.detail} onChange={(e) => setFindings((all) => all.map((x, j) => (j === i ? { ...x, detail: e.target.value } : x)))} />
        </div>
      ))}
      <button className="link" onClick={() => setFindings((all) => [...all, { item: '2.1', detail: '' }])}>理由を足す</button>
      <label>
        チャンネル提供者への説明
        <textarea rows={2} maxLength={2000} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <div className="inline">
        <button onClick={() => void decide('approve')}>承認する</button>
        <button onClick={() => void decide('return')} disabled={!findings.some((f) => f.detail.trim())}>差し戻す</button>
        <button className="danger" onClick={() => void decide('reject')} disabled={!findings.some((f) => f.detail.trim())}>却下する</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** The AI's reply as the apps say it: a narration and its more, or chats made together, each apart (platform REQ-NEARBY-TALK D-22・F-36・D-23・F-38). */
function KeptOutput({ output, chats }: { output: string; chats: number }) {
  const parts = keptParts(output, chats);
  if (parts.length === 1 && !parts[0]?.label) return <span style={{ whiteSpace: 'pre-wrap' }}>{output}</span>;
  return (
    <>
      {parts.map((p, i) => (
        <p key={i} style={{ whiteSpace: 'pre-wrap', margin: '0 0 .4em' }}>
          <strong>{p.label}</strong>: {p.text}
        </p>
      ))}
    </>
  );
}
