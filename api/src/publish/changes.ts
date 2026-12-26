import { b64url, utf8, type ChannelList, type RevokedEntry } from '@yorisoi-console/protocol';
import type { Schemas } from '@yorisoi-console/api-types';
import { isDeepStrictEqual } from 'node:util';

type Change = Schemas['PublicationChange'];
interface Entry {
  id: string;
  version: number;
  name: string;
}

/** The list kept in the records bucket (`published/{seq}.json`), as it was published. */
export function readArchive(text: string): ChannelList {
  const document = JSON.parse(text) as { payload: string };
  return JSON.parse(utf8.decode(b64url.decode(document.payload))) as ChannelList;
}

/**
 * What one publication changed from the one before it: the channels and collections that came in,
 * moved to another version, changed in what the list says, or left. Null [previous]: the first publication.
 */
export function changesBetween(previous: ChannelList | null, current: ChannelList): Change[] {
  return [
    ...changesOf('channel', previous?.channels ?? [], current.channels, current.revoked),
    ...changesOf('collection', previous?.collections ?? [], current.collections ?? [], current.revokedCollections ?? []),
  ];
}

function changesOf(kind: Change['kind'], before: Entry[], after: Entry[], revoked: RevokedEntry[]): Change[] {
  const old = new Map(before.map((e) => [e.id, e]));
  const kept = new Set(after.map((e) => e.id));
  const changes: Change[] = [];
  for (const e of after) {
    const was = old.get(e.id);
    const base = { kind, id: e.id, name: e.name, version: e.version };
    if (!was) changes.push({ ...base, change: 'added' });
    else if (was.version !== e.version) changes.push({ ...base, change: 'updated', previousVersion: was.version });
    else if (!isDeepStrictEqual(own(was), own(e))) changes.push({ ...base, change: 'edited' });
  }
  for (const e of before) {
    if (kept.has(e.id)) continue;
    const base = { kind, id: e.id, name: e.name, version: e.version };
    // The latest revocation of the id: an earlier one may still be listed (DM-001 M-9).
    const why = revoked.filter((r) => r.id === e.id).sort((a, b) => b.revokedAt.localeCompare(a.revokedAt))[0];
    changes.push(why ? { ...base, change: 'revoked', reason: why.reason } : { ...base, change: 'removed' });
  }
  return changes;
}

/** An entry without what a channel gets from its collections (DES-009 M-4): their update shows as their own change. */
function own(entry: Entry): object {
  const { media: _m, resourcesSize: _r, ...rest } = entry as Entry & { media?: unknown; resourcesSize?: unknown };
  return rest;
}
