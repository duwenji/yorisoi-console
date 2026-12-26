import type { ChannelList, CollectionEntry } from '@yorisoi-console/protocol';
import { sampleChannel } from '@yorisoi-console/protocol/testing';
import { describe, expect, it } from 'vitest';
import { changesBetween } from '../src/publish/changes.js';

const collection = (over: Partial<CollectionEntry> = {}) => ({ id: 'rivers', version: 1, name: '東京の川', producerName: '制作の会', ...over }) as CollectionEntry;
const list = (over: Partial<ChannelList>): ChannelList => ({
  type: 'channel-list', format: 1, provider: 'p', seq: 1, issuedAt: '', expiresAt: '', channels: [], revoked: [], collections: [], revokedCollections: [], ...over,
});

describe('changesBetween', () => {
  it('names what a version update moved, by kind', () => {
    const before = list({ channels: [sampleChannel()], collections: [collection()] });
    const after = list({ channels: [sampleChannel({ version: 4, name: '鎌倉の道' })], collections: [collection({ version: 2 })] });
    expect(changesBetween(before, after)).toEqual([
      { kind: 'channel', id: 'kamakura-history', name: '鎌倉の道', version: 4, previousVersion: 3, change: 'updated' },
      { kind: 'collection', id: 'rivers', name: '東京の川', version: 2, previousVersion: 1, change: 'updated' },
    ]);
  });

  it('says nothing when only the order of keys or what comes from collections differs', () => {
    const { id, ...rest } = sampleChannel({ media: ['image'], resourcesSize: 10 });
    expect(changesBetween(list({ channels: [sampleChannel()] }), list({ channels: [{ ...rest, id }] }))).toEqual([]);
  });

  it('tells an edit at the same version', () => {
    const after = list({ channels: [sampleChannel({ publisherName: '新しい名前' })] });
    expect(changesBetween(list({ channels: [sampleChannel()] }), after)).toMatchObject([{ change: 'edited', version: 3 }]);
  });

  it('gives the latest reason of a revocation, apart for channels and collections of the same id', () => {
    const before = list({ channels: [sampleChannel({ id: 'rivers' })], collections: [collection()] });
    const after = list({
      revokedCollections: [
        { id: 'rivers', reason: '古い理由', revokedAt: '2026-10-01T00:00:00.000Z' },
        { id: 'rivers', reason: '新しい理由', revokedAt: '2026-10-02T00:00:00.000Z' },
      ],
    });
    expect(changesBetween(before, after)).toMatchObject([
      { kind: 'channel', id: 'rivers', change: 'removed' },
      { kind: 'collection', id: 'rivers', change: 'revoked', reason: '新しい理由' },
    ]);
  });
});
