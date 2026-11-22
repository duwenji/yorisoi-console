import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EXCLUSION_KINDS, SCENES, SOURCE_KINDS, WEB_EXCLUSION_SCHEMA, WEB_SOURCES_SCHEMA } from '@yorisoi-console/protocol/web-sources';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { auditItem, guarded, type Deps, type WebSourcesDeps } from './deps.js';
import { fail, ifMatch, json, noContent, object, requireOperator, requiredText, text, withEtag, type Request, type Response } from './http.js';
import { transact } from './publisher.js';
import type { Item } from './shared.js';
import { ulid } from './util.js';

// The ledger of the pages the apps' preparer may read and the exclusion list over them (console DES-015,
// platform ADR-AGENT A-21〜A-26): kept row by row, decided by the operator, delivered as versioned files where
// the spot tiles are served.

type Scene = (typeof SCENES)[number];
interface Read {
  url: string;
  form: 'feed' | 'list';
  title?: string;
}
interface Match {
  domain?: string;
  prefix?: string;
}
type Decision = 'pending' | 'adopted' | 'edited' | 'unused';

const PREFECTURE = /^(0[0-9]|[1-3][0-9]|4[0-7])$/;
const ROW_ID = /^[a-z0-9-]{3,60}$/;
const DOMAIN = /^[a-z0-9.-]+\.[a-z]{2,}$/;
const LEDGER = (pp: string) => `LEDGER#${pp}`;
const EXCLUSION = 'EXCLUSION';
const PREFECTURES = Array.from({ length: 48 }, (_, i) => String(i).padStart(2, '0'));

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats.default(ajv);
const checkSources = ajv.compile(WEB_SOURCES_SCHEMA);
const checkExclusion = ajv.compile(WEB_EXCLUSION_SCHEMA);

function webOf(deps: Deps): WebSourcesDeps {
  return deps.webSources ?? fail('not_found', 'the spot tiles are not deployed with this console');
}

function prefecture(req: Request): string {
  const pp = req.params.pp ?? '';
  return PREFECTURE.test(pp) ? pp : fail('not_found', `no prefecture ${pp}`);
}

// ---- the same site and the exclusion (DES-015 W-4・W-9) ----

const host = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/**
 * The part of a host that stays the same across one local government's site: from `city.` `town.` `vill.`
 * `pref.` `metro.` on, or the host without `www`. Stricter than core-web's registrable domain, never wider.
 */
export function siteOf(url: string): string {
  const h = host(url);
  const m = /(?:^|\.)((?:city|town|vill|pref|metro)\.[a-z0-9.-]+)$/.exec(h);
  return m ? m[1]! : h.replace(/^www\./, '');
}

export function sameSite(site: string, url: string): boolean {
  const s = siteOf(site);
  const h = host(url);
  return s !== '' && (h === s || h.endsWith(`.${s}`)) && /^https?:\/\//.test(url);
}

export function excludedBy(entries: { match: Match }[], url: string): Match | undefined {
  const h = host(url);
  return entries.find(({ match }) => (match.domain ? h === match.domain || h.endsWith(`.${match.domain}`) : match.prefix ? url.startsWith(match.prefix) : false))?.match;
}

// ---- reading the body ----

function reads(body: Record<string, unknown>, site: string | undefined): Read[] {
  const value = body.reads;
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) return fail('invalid_request', 'reads: 1 to 5', [{ path: '/reads', message: '1–5 items' }]);
  return value.map((r, i) => {
    const o = object(r);
    const url = requiredText(o, 'url', { max: 2000, pattern: /^https?:\/\// });
    const form = o.form === 'feed' || o.form === 'list' ? o.form : fail('invalid_request', 'form is feed or list', [{ path: `/reads/${i}/form`, message: 'feed | list' }]);
    const title = text(o, 'title', { max: 40, optional: true });
    if (site && !sameSite(site, url)) fail('invalid_request', `${url} is not on ${siteOf(site)}`, [{ path: `/reads/${i}/url`, message: 'another site' }]);
    return { url, form, ...(title ? { title } : {}) };
  });
}

function scenes(body: Record<string, unknown>): Scene[] {
  const value = body.scenes;
  const ok = Array.isArray(value) && value.length >= 1 && value.every((s) => (SCENES as readonly string[]).includes(s as string));
  return ok ? [...new Set(value as Scene[])] : fail('invalid_request', `scenes: some of ${SCENES.join(', ')}`, [{ path: '/scenes', message: 'bad scenes' }]);
}

// ---- views ----

function rowView(item: Item) {
  return {
    id: String(item.id),
    name: String(item.name),
    kind: String(item.kind),
    scope: item.scope,
    reads: (item.reads as Read[] | undefined) ?? [],
    scenes: (item.scenes as Scene[] | undefined) ?? [],
    status: String(item.status ?? 'ok'),
    ...(item.site ? { site: String(item.site) } : {}),
    ...(item.checkedAt ? { checkedAt: String(item.checkedAt) } : {}),
    decision: String(item.decision ?? 'pending'),
    ...(item.candidate ? { candidate: item.candidate } : {}),
    candidateChanged: Boolean(item.candidateChanged),
    ...(item.decidedAt ? { decidedAt: String(item.decidedAt), decidedBy: String(item.decidedBy) } : {}),
    rev: Number(item.rev),
  };
}

const entryView = (item: Item) => ({
  entryId: String(item.entryId),
  match: item.match as Match,
  kind: String(item.kind),
  reason: String(item.reason ?? ''),
  trigger: String(item.trigger ?? ''),
  addedAt: String(item.addedAt),
  addedBy: String(item.addedBy ?? ''),
});

// ---- the table ----

async function meta(deps: Deps, PK: string): Promise<Item> {
  return (await deps.db.send(new GetCommand({ TableName: deps.table, Key: { PK, SK: 'META' }, ConsistentRead: true }))).Item ?? { version: 0 };
}

async function ledgerRows(deps: Deps, pp: string): Promise<Item[]> {
  const items: Item[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const out = await deps.db.send(new QueryCommand({
      TableName: deps.table, KeyConditionExpression: 'PK = :p AND begins_with(SK, :r)', ExpressionAttributeValues: { ':p': LEDGER(pp), ':r': 'ROW#' },
      ConsistentRead: true, ExclusiveStartKey: start,
    }));
    items.push(...(out.Items ?? []));
    start = out.LastEvaluatedKey;
  } while (start);
  return items;
}

async function entries(deps: Deps): Promise<Item[]> {
  const out = await deps.db.send(new QueryCommand({
    TableName: deps.table, KeyConditionExpression: 'PK = :p AND begins_with(SK, :e)', ExpressionAttributeValues: { ':p': EXCLUSION, ':e': 'ENTRY#' }, ConsistentRead: true,
  }));
  return out.Items ?? [];
}

async function row(deps: Deps, pp: string, id: string): Promise<Item> {
  const out = await deps.db.send(new GetCommand({ TableName: deps.table, Key: { PK: LEDGER(pp), SK: `ROW#${id}` }, ConsistentRead: true }));
  return out.Item ?? fail('not_found', `no row ${id}`);
}

// ---- the ledger ----

export async function listLedger(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  webOf(deps);
  const items = await Promise.all(PREFECTURES.map(async (pp) => {
    const [m, rows] = await Promise.all([meta(deps, LEDGER(pp)), ledgerRows(deps, pp)]);
    const count = (f: (r: Item) => boolean) => rows.filter(f).length;
    return {
      prefecture: pp,
      version: Number(m.version ?? 0),
      ...(m.publishedAt ? { publishedAt: String(m.publishedAt) } : {}),
      ...(m.candidatesAt ? { candidatesAt: String(m.candidatesAt) } : {}),
      rows: rows.length,
      ok: count((r) => (r.candidate as Item | undefined)?.check === 'ok'),
      review: count((r) => (r.candidate as Item | undefined)?.check === 'review'),
      unreadable: count((r) => (r.candidate as Item | undefined)?.check === 'unreadable'),
      pending: count((r) => r.decision === 'pending'),
      decided: count((r) => r.decision !== 'pending'),
      changed: count((r) => Boolean(r.candidateChanged)),
    };
  }));
  return json(200, { items });
}

export async function getLedger(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const pp = prefecture(req);
  const [m, rows] = await Promise.all([meta(deps, LEDGER(pp)), ledgerRows(deps, pp)]);
  return json(200, {
    prefecture: pp,
    version: Number(m.version ?? 0),
    ...(m.publishedAt ? { publishedAt: String(m.publishedAt) } : {}),
    items: rows.map(rowView).sort((a, b) => a.id.localeCompare(b.id)),
  });
}

interface CandidateRow {
  code: string;
  name: string;
  kind: 'municipality' | 'prefecture';
  site: string | null;
  wikidata: string | null;
  check: 'ok' | 'review' | 'unreadable';
  why: string[];
  reads: Read[];
  title?: string;
}

/** DES-015 W-2: the batch's candidates; a decided row keeps what was decided and is marked when they differ. */
export async function importCandidates(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const web = webOf(deps);
  const pp = prefecture(req);
  const raw = await web.readCandidates(pp);
  if (raw === undefined) return fail('not_found', `no candidates for ${pp} yet`);
  const doc = JSON.parse(raw) as { generatedAt: string; scenes?: Scene[]; rows: CandidateRow[] };
  const existing = new Map((await ledgerRows(deps, pp)).map((r) => [String(r.id), r]));
  const at = deps.now().toISOString();
  const checkedAt = doc.generatedAt.slice(0, 10);
  let added = 0, replaced = 0, changed = 0;
  for (const c of doc.rows) {
    if (!/^\d{6}$/.test(c.code)) continue;
    const id = `${c.kind === 'prefecture' ? 'p' : 'm'}-${c.code}`;
    const candidate = { site: c.site, wikidata: c.wikidata, check: c.check, why: c.why, reads: c.reads, ...(c.title ? { title: c.title } : {}), generatedAt: doc.generatedAt };
    const old = existing.get(id);
    if (old && old.decision !== 'pending') {
      const decidedUrls = ((old.reads as Read[] | undefined) ?? []).map((r) => r.url).join(' ');
      const differs = (c.site ?? '') !== String(old.site ?? '') || c.reads.map((r) => r.url).join(' ') !== decidedUrls;
      if (differs) changed++;
      await deps.db.send(new UpdateCommand({
        TableName: deps.table, Key: { PK: LEDGER(pp), SK: `ROW#${id}` },
        UpdateExpression: 'SET candidate = :c, candidateChanged = :d, rev = rev + :one',
        ExpressionAttributeValues: { ':c': candidate, ':d': differs, ':one': 1 },
      }));
      continue;
    }
    if (old) replaced++;
    else added++;
    await deps.db.send(new PutCommand({
      TableName: deps.table,
      Item: {
        PK: LEDGER(pp), SK: `ROW#${id}`, type: 'ledger-row', id, code: c.code, name: c.name.slice(0, 40), kind: c.kind,
        scope: c.kind === 'prefecture' ? { level: 'prefecture' } : { level: 'municipality', code: c.code },
        ...(c.site ? { site: c.site } : {}),
        reads: c.reads.slice(0, 5), scenes: doc.scenes ?? ['livelihood', 'events'], status: c.check === 'unreadable' ? 'unreadable' : 'ok', checkedAt,
        decision: 'pending', candidate, candidateChanged: false, rev: Number(old?.rev ?? 0) + 1,
      },
    }));
  }
  const counts = { added, replaced, changed };
  await transact(deps, [
    { Update: { TableName: deps.table, Key: { PK: LEDGER(pp), SK: 'META' }, UpdateExpression: 'SET importedAt = :a, candidatesAt = :g', ExpressionAttributeValues: { ':a': at, ':g': doc.generatedAt } } },
    auditItem(deps, req.caller, { action: 'ledger.import', target: LEDGER(pp), detail: { ...counts, candidatesAt: doc.generatedAt } }),
  ], {});
  return json(200, counts);
}

/** DES-015 W-3・W-4・W-7: one row's decision and what the operator changed. */
export async function decideRow(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const pp = prefecture(req);
  const id = req.params.id ?? '';
  const rev = ifMatch(req);
  const body = object(req.body);
  const old = await row(deps, pp, id);
  const decision = body.decision;
  if (decision !== 'adopted' && decision !== 'edited' && decision !== 'unused') return fail('invalid_request', 'decision is adopted, edited or unused');
  const after: Item = { ...old };
  if (decision === 'edited') {
    const name = text(body, 'name', { max: 40, optional: true });
    if (name) after.name = name;
    if (body.reads !== undefined) after.reads = reads(body, String(old.site ?? '') || undefined);
    if (body.scenes !== undefined) after.scenes = scenes(body);
    if (body.status !== undefined) after.status = body.status === 'ok' || body.status === 'unreadable' ? body.status : fail('invalid_request', 'status is ok or unreadable');
  }
  if (decision !== 'unused') {
    if (after.status === 'unreadable') return fail('invalid_state', 'an unreadable row is not adopted; check it can be read and set its status to ok');
    if (((after.reads as Read[] | undefined) ?? []).length === 0) return fail('invalid_state', 'a row with nothing to read is not adopted');
    const ex = (await entries(deps)).map((e) => ({ match: e.match as Match }));
    const hit = (after.reads as Read[]).map((r) => excludedBy(ex, r.url)).find(Boolean);
    if (hit) return fail('invalid_state', `a read is excluded by ${hit.domain ?? hit.prefix}`);
  }
  const at = deps.now().toISOString();
  const next: Item = { ...after, decision, candidateChanged: false, decidedAt: at, decidedBy: req.caller.sub, rev: rev + 1 };
  await transact(deps, [
    { Put: { TableName: deps.table, Item: next, ConditionExpression: 'rev = :rev', ExpressionAttributeValues: { ':rev': rev } } },
    auditItem(deps, req.caller, {
      action: `ledger.${decision}`, target: `${LEDGER(pp)}#${id}`,
      detail: { before: { name: old.name, reads: old.reads, scenes: old.scenes, status: old.status, decision: old.decision }, after: { name: next.name, reads: next.reads, scenes: next.scenes, status: next.status } },
    }),
  ], { 0: ['precondition_failed', 'changed by someone else; read it again'] });
  return withEtag(200, rowView(next) as { rev: number });
}

/** DES-015 W-16: the pending rows whose check passed, with something to read and nothing excluded. */
export async function adoptChecked(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const pp = prefecture(req);
  const ex = (await entries(deps)).map((e) => ({ match: e.match as Match }));
  const rows = (await ledgerRows(deps, pp)).filter((r) => {
    const c = r.candidate as Item | undefined;
    const rs = (r.reads as Read[] | undefined) ?? [];
    return r.decision === 'pending' && c?.check === 'ok' && r.status !== 'unreadable' && !r.candidateChanged && rs.length > 0 && !rs.some((x) => excludedBy(ex, x.url));
  });
  const at = deps.now().toISOString();
  let adopted = 0;
  for (const r of rows) {
    try {
      await transact(deps, [
        {
          Update: {
            TableName: deps.table, Key: { PK: LEDGER(pp), SK: `ROW#${String(r.id)}` },
            UpdateExpression: 'SET decision = :d, decidedAt = :a, decidedBy = :b, rev = rev + :one',
            ConditionExpression: 'rev = :rev AND decision = :p',
            ExpressionAttributeValues: { ':d': 'adopted', ':a': at, ':b': req.caller.sub, ':one': 1, ':rev': r.rev, ':p': 'pending' },
          },
        },
        auditItem(deps, req.caller, { action: 'ledger.adopted', target: `${LEDGER(pp)}#${String(r.id)}`, detail: { checked: true } }),
      ], {});
      adopted++;
    } catch {
      // Changed meanwhile: left for the operator.
    }
  }
  return json(200, { adopted });
}

/** DES-015 W-5: a row the batch can't make (national, tourism, association). */
export async function addRow(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const pp = prefecture(req);
  const body = object(req.body);
  const kind = body.kind;
  // The municipal and prefectural rows come from the candidates (W-2); these are the others (W-5).
  if (kind !== 'national' && kind !== 'tourism' && kind !== 'association') return fail('invalid_request', `kind is national, tourism or association (of ${SOURCE_KINDS.join(', ')})`);
  const name = requiredText(body, 'name', { max: 40 });
  const scope = object(body.scope);
  const level = scope.level;
  if (level !== 'national' && level !== 'prefecture' && level !== 'municipality') return fail('invalid_request', 'scope.level is national, prefecture or municipality');
  const code = level === 'municipality' ? requiredText(scope, 'code', { max: 6, min: 6, pattern: /^\d{6}$/ }) : undefined;
  if ((level === 'national') !== (pp === '00')) return fail('invalid_request', 'a national row goes in 00, and only there');
  const rs = reads(body, undefined);
  const site = rs[0]!.url;
  for (const r of rs) if (!sameSite(site, r.url)) fail('invalid_request', `${r.url} is not on ${siteOf(site)}`);
  const id = text(body, 'id', { max: 60, min: 3, pattern: ROW_ID, optional: true }) ?? `x-${ulid(deps.now().getTime()).toLowerCase()}`;
  const at = deps.now().toISOString();
  const item: Item = {
    PK: LEDGER(pp), SK: `ROW#${id}`, type: 'ledger-row', id, name, kind, scope: { level, ...(code ? { code } : {}) }, site, reads: rs, scenes: scenes(body),
    status: 'ok', checkedAt: at.slice(0, 10), decision: 'edited', candidateChanged: false, decidedAt: at, decidedBy: req.caller.sub, rev: 1,
  };
  const ex = (await entries(deps)).map((e) => ({ match: e.match as Match }));
  const hit = rs.map((r) => excludedBy(ex, r.url)).find(Boolean);
  if (hit) return fail('invalid_state', `a read is excluded by ${hit.domain ?? hit.prefix}`);
  await transact(deps, [
    { Put: { TableName: deps.table, Item: item, ConditionExpression: 'attribute_not_exists(PK)' } },
    auditItem(deps, req.caller, { action: 'ledger.add', target: `${LEDGER(pp)}#${id}`, detail: { name, kind, reads: rs } }),
  ], { 0: ['already_registered', `row ${id} exists`] });
  return withEtag(201, rowView(item) as { rev: number });
}

/** The delivered file of one prefecture (DES-015 W-13・W-14), or why it can't be. */
export function ledgerFile(pp: string, version: number, rows: Item[], ex: { match: Match }[], at: string) {
  const problems: string[] = [];
  const sources = rows
    .filter((r) => r.decision === 'adopted' || r.decision === 'edited')
    .filter((r) => ((r.reads as Read[] | undefined) ?? []).length > 0)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((r) => {
      for (const x of r.reads as Read[]) {
        const hit = excludedBy(ex, x.url);
        if (hit) problems.push(`${String(r.id)}: ${x.url} is excluded by ${hit.domain ?? hit.prefix}`);
      }
      return {
        id: String(r.id), name: String(r.name), kind: String(r.kind), scope: r.scope,
        reads: (r.reads as Read[]).map((x) => ({ url: x.url, form: x.form, ...(x.title ? { title: x.title } : {}) })),
        scenes: r.scenes, status: String(r.status ?? 'ok'), checkedAt: String(r.checkedAt ?? at.slice(0, 10)),
      };
    });
  const doc = { version, generatedAt: at.replace(/\.\d{3}Z$/, 'Z'), prefecture: pp, sources };
  if (!checkSources(doc)) problems.push(...(checkSources.errors ?? []).map((e) => `${e.instancePath} ${e.message}`));
  return { doc, problems };
}

export async function publishLedger(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const pp = prefecture(req);
  return json(200, await publishPrefecture(deps, req, pp));
}

async function publishPrefecture(deps: Deps, req: Request, pp: string) {
  const web = webOf(deps);
  const m = await meta(deps, LEDGER(pp));
  const version = Number(m.version ?? 0) + 1;
  const at = deps.now().toISOString();
  const ex = (await entries(deps)).map((e) => ({ match: e.match as Match }));
  const { doc, problems } = ledgerFile(pp, version, await ledgerRows(deps, pp), ex, at);
  if (problems.length > 0) return fail('invalid_state', 'the ledger cannot be published', problems.slice(0, 20).map((p) => ({ path: '/sources', message: p })));
  await guarded(() => transact(deps, [
    {
      Update: {
        TableName: deps.table, Key: { PK: LEDGER(pp), SK: 'META' }, UpdateExpression: 'SET version = :v, publishedAt = :a',
        ConditionExpression: 'attribute_not_exists(version) OR version = :old', ExpressionAttributeValues: { ':v': version, ':a': at, ':old': version - 1 },
      },
    },
    auditItem(deps, req.caller, { action: 'ledger.publish', target: LEDGER(pp), detail: { version, sources: doc.sources.length } }),
  ], {}));
  const key = `web-sources/${pp}.json`;
  await web.put(key, JSON.stringify(doc));
  await web.invalidate([`/${key}`]);
  return { prefecture: pp, version, sources: doc.sources.length };
}

// ---- the exclusion list ----

export async function getExclusion(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const m = await meta(deps, EXCLUSION);
  const items = (await entries(deps)).map(entryView).sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  return json(200, { version: Number(m.version ?? 0), ...(m.publishedAt ? { publishedAt: String(m.publishedAt) } : {}), items });
}

function matchOf(body: Record<string, unknown>): Match {
  const m = object(body.match);
  if (typeof m.domain === 'string') {
    const domain = m.domain.trim().toLowerCase().replace(/^\*\./, '');
    return DOMAIN.test(domain) ? { domain } : fail('invalid_request', 'a domain such as example.com', [{ path: '/match/domain', message: 'bad domain' }]);
  }
  return { prefix: requiredText(m, 'prefix', { max: 2000, pattern: /^https?:\/\/[^/]+/ }) };
}

/** How many ledger rows an entry would hit, for the operator to see before adding it (W-9). */
async function ledgerHits(deps: Deps, match: Match): Promise<{ prefecture: string; id: string }[]> {
  const out: { prefecture: string; id: string }[] = [];
  for (const pp of PREFECTURES) {
    for (const r of await ledgerRows(deps, pp)) {
      const urls = [String(r.site ?? ''), ...((r.reads as Read[] | undefined) ?? []).map((x) => x.url)].filter(Boolean);
      if (urls.some((u) => excludedBy([{ match }], u))) out.push({ prefecture: pp, id: String(r.id) });
    }
  }
  return out;
}

export async function previewExclusion(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  return json(200, { hits: await ledgerHits(deps, matchOf(object(req.body))) });
}

export async function addExclusion(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const body = object(req.body);
  const entry = await putEntry(deps, req, body, body.kind);
  const published = body.publish === true ? await publishExclusionNow(deps, req) : undefined;
  return json(201, { ...entry, ...(published ? { published } : {}) });
}

async function putEntry(deps: Deps, req: Request, body: Record<string, unknown>, kind: unknown) {
  const match = matchOf(body);
  if (!(EXCLUSION_KINDS as readonly unknown[]).includes(kind)) return fail('invalid_request', `kind is one of ${EXCLUSION_KINDS.join(', ')}`);
  const reason = requiredText(body, 'reason', { max: 500 });
  const trigger = text(body, 'trigger', { max: 200, optional: true }) ?? '';
  const at = deps.now();
  const entryId = ulid(at.getTime());
  const item: Item = { PK: EXCLUSION, SK: `ENTRY#${entryId}`, type: 'exclusion', entryId, match, kind, reason, trigger, addedAt: at.toISOString().slice(0, 10), addedBy: req.caller.sub };
  await transact(deps, [
    { Put: { TableName: deps.table, Item: item } },
    auditItem(deps, req.caller, { action: 'exclusion.add', target: `${EXCLUSION}#${entryId}`, reason, detail: { match, kind, trigger } }),
  ], {});
  return entryView(item);
}

export async function removeExclusion(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const entryId = req.params.entryId ?? '';
  await transact(deps, [
    { Delete: { TableName: deps.table, Key: { PK: EXCLUSION, SK: `ENTRY#${entryId}` }, ConditionExpression: 'attribute_exists(PK)' } },
    auditItem(deps, req.caller, { action: 'exclusion.remove', target: `${EXCLUSION}#${entryId}` }),
  ], { 0: ['not_found', `no entry ${entryId}`] });
  return noContent();
}

/** The delivered exclusion list (W-8): the scope, the kind and the day only. */
export function exclusionFile(version: number, items: Item[], at: string) {
  const doc = {
    version,
    publishedAt: at.replace(/\.\d{3}Z$/, 'Z'),
    entries: items
      .map((e) => ({ match: e.match as Match, kind: String(e.kind), addedAt: String(e.addedAt) }))
      .sort((a, b) => a.addedAt.localeCompare(b.addedAt) || JSON.stringify(a.match).localeCompare(JSON.stringify(b.match))),
  };
  const problems = checkExclusion(doc) ? [] : (checkExclusion.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  return { doc, problems };
}

async function publishExclusionNow(deps: Deps, req: Request) {
  const web = webOf(deps);
  const m = await meta(deps, EXCLUSION);
  const version = Number(m.version ?? 0) + 1;
  const at = deps.now().toISOString();
  const { doc, problems } = exclusionFile(version, await entries(deps), at);
  if (problems.length > 0) return fail('invalid_state', 'the exclusion list cannot be published', problems.map((p) => ({ path: '/entries', message: p })));
  await guarded(() => transact(deps, [
    {
      Update: {
        TableName: deps.table, Key: { PK: EXCLUSION, SK: 'META' }, UpdateExpression: 'SET version = :v, publishedAt = :a',
        ConditionExpression: 'attribute_not_exists(version) OR version = :old', ExpressionAttributeValues: { ':v': version, ':a': at, ':old': version - 1 },
      },
    },
    auditItem(deps, req.caller, { action: 'exclusion.publish', target: EXCLUSION, detail: { version, entries: doc.entries.length } }),
  ], {}));
  await web.put('web-exclusion.json', JSON.stringify(doc));
  await web.invalidate(['/web-exclusion.json']);
  return { version, entries: doc.entries.length };
}

export async function publishExclusion(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  return json(200, await publishExclusionNow(deps, req));
}

/**
 * DES-015 W-11: a site asked not to be read. Its ledger rows are no longer used, the site is excluded, and the
 * exclusion list and the prefectures it touched are published.
 */
export async function optOut(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const body = object(req.body);
  const match = matchOf(body);
  const hits = await ledgerHits(deps, match);
  const entry = await putEntry(deps, req, body, 'opt-out');
  const at = deps.now().toISOString();
  for (const h of hits) {
    await transact(deps, [
      {
        Update: {
          TableName: deps.table, Key: { PK: LEDGER(h.prefecture), SK: `ROW#${h.id}` },
          UpdateExpression: 'SET decision = :u, decidedAt = :a, decidedBy = :b, rev = rev + :one', ExpressionAttributeValues: { ':u': 'unused', ':a': at, ':b': req.caller.sub, ':one': 1 },
        },
      },
      auditItem(deps, req.caller, { action: 'ledger.unused', target: `${LEDGER(h.prefecture)}#${h.id}`, reason: 'opt-out', detail: { entryId: entry.entryId } }),
    ], {});
  }
  const exclusion = await publishExclusionNow(deps, req);
  const prefectures = [...new Set(hits.map((h) => h.prefecture))];
  const ledgers = [];
  for (const pp of prefectures) if (Number((await meta(deps, LEDGER(pp))).version ?? 0) > 0) ledgers.push(await publishPrefecture(deps, req, pp));
  return json(200, { entry, unused: hits, exclusion, ledgers });
}
