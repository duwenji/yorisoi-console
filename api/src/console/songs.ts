import type { Deps } from './deps.js';
import { fail, json, type Request, type Response } from './http.js';

/** A song of the operator's catalog (platform API-SONGS), as much as the editor needs. */
interface CatalogSong { id: string; title: string; romaji?: string; seasons: string[]; note?: string; file: string }

/**
 * The songs delivered now, for a cue's `{ "as": "song" }` (platform API-CHANNEL-PACKAGE「場所と結んだ歌」), each with a
 * short-lived URL to listen to it. The catalog is what the machine review checks the ids against.
 */
export async function listSongs(deps: Deps, _req: Request): Promise<Response> {
  if (!deps.songs) return fail('not_found', 'no songs are delivered here');
  const text = await deps.songs.readCatalog();
  const songs = text ? ((JSON.parse(text) as { songs?: CatalogSong[] }).songs ?? []) : [];
  const items = await Promise.all(songs.map(async (s) => ({
    songId: s.id, title: s.title, ...(s.romaji ? { romaji: s.romaji } : {}), seasons: s.seasons, ...(s.note ? { note: s.note } : {}),
    audioUrl: await deps.songs!.presign(s.file),
  })));
  return json(200, { items });
}
