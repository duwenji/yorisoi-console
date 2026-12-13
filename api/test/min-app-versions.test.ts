import { describe, expect, it } from 'vitest';
import { appsWith, channelMinVersions, collectionMinVersions, DEFAULT_STAGE_VERSIONS } from '../src/console/deps.js';
import { NO_APP_VERSION } from '@yorisoi-console/protocol';

/** platform MATERIALS D-60: large collections, and channels that use them or more than 5, need the app that reads them from a file. */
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

/** platform REQ-CHANNEL-CONTROLS D-13: a channel using spots.skip by id, cue activities or a point's AI guide needs the app that reads them. */
describe('minAppVersions for the channel controls', () => {
  it('needs a version no app has until the apps that read them are configured', () => {
    const deps = { apps: appsWith(DEFAULT_STAGE_VERSIONS) };
    expect(channelMinVersions(deps, 1, ['walk', 'cycle'], [], false, true)).toEqual({ sanpoguide: NO_APP_VERSION, cycleguide: NO_APP_VERSION });
    expect(channelMinVersions(deps, 0, ['walk', 'cycle'], [])).toEqual({ sanpoguide: 1, cycleguide: 1 });
  });

  it('takes the latest of the stage, large collections and the controls', () => {
    const deps = { apps: appsWith(DEFAULT_STAGE_VERSIONS, { sanpoguide: 34 }, { sanpoguide: 35, tabiguide: 3 }) };
    expect(channelMinVersions(deps, 1, ['walk', 'travel'], [], false, true)).toEqual({ sanpoguide: 35, tabiguide: 3 });
    expect(channelMinVersions(deps, 1, ['walk', 'travel'], [], true, false)).toEqual({ sanpoguide: 34, tabiguide: NO_APP_VERSION });
  });
});
