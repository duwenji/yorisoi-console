import { describe, expect, it } from 'vitest';
import { appsWith, channelMinVersions, collectionMinVersions, DEFAULT_STAGE_VERSIONS } from '../src/console/deps.js';
import { NO_APP_VERSION } from '@yorisoi-console/protocol';

/** platform REQ-LARGE-COLLECTIONS D-9: large collections, and channels that use them or more than 5, need the app that reads them from a file. */
describe('minAppVersions for large collections', () => {
  it('needs a version no app has until the apps that read them are configured', () => {
    const deps = { apps: appsWith(DEFAULT_STAGE_VERSIONS) };
    expect(collectionMinVersions(deps, 1, undefined)).toEqual({ sanpoguide: 1, cycleguide: NO_APP_VERSION, tabiguide: 1 });
    expect(collectionMinVersions(deps, 1, undefined, true)).toEqual({ sanpoguide: NO_APP_VERSION, cycleguide: NO_APP_VERSION, tabiguide: NO_APP_VERSION });
    expect(channelMinVersions(deps, 1, ['walk', 'travel'], [], true)).toEqual({ sanpoguide: NO_APP_VERSION, tabiguide: NO_APP_VERSION });
  });

  it('takes the later of the version for the stage and the one for large collections', () => {
    const deps = { apps: appsWith(DEFAULT_STAGE_VERSIONS, { sanpoguide: 40, tabiguide: 3 }) };
    expect(collectionMinVersions(deps, 1, ['sanpoguide', 'tabiguide'], true)).toEqual({ sanpoguide: 40, tabiguide: 3 });
    expect(collectionMinVersions(deps, 1, ['sanpoguide', 'tabiguide'])).toEqual({ sanpoguide: 1, tabiguide: 1 });
    // A stage no app shows yet still wins.
    expect(collectionMinVersions(deps, 2, ['sanpoguide'], true)).toEqual({ sanpoguide: NO_APP_VERSION });
    expect(channelMinVersions(deps, 1, ['walk', 'travel'], [], true)).toEqual({ sanpoguide: 40, tabiguide: 3 });
    expect(channelMinVersions(deps, 1, ['walk', 'travel'], [])).toEqual({ sanpoguide: 1, tabiguide: 1 });
  });
});
