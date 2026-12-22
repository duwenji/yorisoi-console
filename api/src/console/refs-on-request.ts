import { auditItem, type Deps, type RefsOnRequestDeps } from './deps.js';
import { fail, json, noContent, requireOperator, type Request, type Response } from './http.js';
import { transact } from './publisher.js';

/**
 * The ties the relay made between spots and Wikipedia articles by place, for the operator to read and take out
 * (platform REQ-SPOT-REFERENCES F-37). The records are the tiles stack's `_state/refs-on-request/{geohash}.json`
 * (yorisoi-console tiles/on_request.py); taking one out is done by its function, which also takes the text out of
 * the refs layer and keeps the spot from being tied again.
 */

const TILE = /^[0-9b-hjkmnp-z]{5}$/;
const KIND = /^(node|way|relation)$/;
const ID = /^[1-9][0-9]{0,18}$/;
const STATUSES = ['found', 'none', 'removed'] as const;

export interface RefsRecord {
  status: (typeof STATUSES)[number];
  name?: string;
  title?: string;
  meters?: number;
  kinds?: string[];
  why?: string;
  at?: string;
  removedAt?: string;
}

function refsOf(deps: Deps): RefsOnRequestDeps {
  return deps.refsOnRequest ?? fail('not_found', 'the spot tiles are not deployed with this console');
}

const articleUrl = (title: string) => `https://ja.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;

/** GET /api/admin/refs-on-request?status=found: the ties, the latest first (F-37). */
export async function listRefsOnRequest(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const status = req.query.status ?? 'found';
  if (!(STATUSES as readonly string[]).includes(status) && status !== 'all') fail('invalid_request', 'status is found, none, removed or all');
  const files = await refsOf(deps).list();
  const items = Object.entries(files)
    .flatMap(([tile, body]) => Object.entries(body.spots ?? {}).map(([spot, r]) => ({ tile, spot, ...r })))
    .filter((r) => status === 'all' || r.status === status)
    .map((r) => (r.title ? { ...r, url: articleUrl(r.title) } : r))
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || a.tile.localeCompare(b.tile) || a.spot.localeCompare(b.spot));
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const body of Object.values(files)) for (const r of Object.values(body.spots ?? {})) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return json(200, { items, counts });
}

/** DELETE /api/admin/refs-on-request/{tile}/{kind}/{id}: takes a tie out, its text out of the layer (F-37). */
export async function removeRefOnRequest(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const { tile = '', kind = '', osmId: id = '' } = req.params;
  if (!TILE.test(tile) || !KIND.test(kind) || !ID.test(id)) fail('invalid_request', 'a geohash of 5 and a spot id');
  const spot = `${kind}/${id}`;
  await refsOf(deps).remove(tile, spot);
  await transact(deps, [auditItem(deps, req.caller, { action: 'refs.remove', target: `REFS#${tile}#${spot}` })], {});
  return noContent();
}
