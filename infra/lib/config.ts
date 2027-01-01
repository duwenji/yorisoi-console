/** Settings of one deployment: the development or the production account (ARCH-001 A-2). */
export interface EnvConfig {
  name: 'dev' | 'prod';
  /** Optional: when set, the stack is pinned to this account. */
  account?: string;
  region: 'ap-northeast-1';
  providerName: string;
  /**
   * The root public key (base64url, 32 bytes), pinned so the publisher only puts out what chains to it
   * (ARCH-001 A-9). The development provider has its own root key and is never built into the app.
   */
  rootPublicKey: string;
  /** Signing keys in KMS, one per period (ARCH-001 A-8: a new key every six months). */
  signingKeyIds: string[];
  reviewPolicyUrl?: string;
  termsUrl?: string;
  /** The discovery document's `contact`: where reports and rights claims go (platform AI-ROLES H-11, MATERIALS D-21). */
  contact?: string;
  /** Where alarms go; set it before the first deployment. */
  alarmEmail?: string;
  /** The names it answers at in production (ARCH-001 A-24): the approved channel list, and the console. */
  publicDomainName?: string;
  consoleDomainName?: string;
  /**
   * The publishers' emails (ARCH-001 A-19): sent with SES from a verified domain, or only recorded
   * (`log`) where there is no sending domain yet (T-7) or SES is still in the sandbox (T-8).
   */
  notify: { mode: 'log' } | { mode: 'ses'; from: string };
  /**
   * By app id (`KNOWN_APPS` in packages/protocol; DES-011 N-4): the version (versionCode) that first
   * shows each app stage of material (API-001 C-21, DES-008 K-6): 0 no material, 1 text and
   * images, 2 audio, 3 video. Changed here, through a pull request, as app versions ship; until
   * then material needs a version no app has.
   */
  appStageVersions: Record<string, Record<number, number>>;
  /**
   * By app id: the first version (versionCode) that reads a collection over 2MB from a file and takes
   * more than 5 collections a channel (platform MATERIALS D-60). An app left out gets such
   * collections and channels only with a version no app has. Changed here as app versions ship.
   */
  appLargeCollectionVersions: Record<string, number>;
  /**
   * By app id: the first version (versionCode) that reads a channel's `spots.skip` ids, cue `activities` and a
   * point cue's AI guide (platform REQ-CHANNEL-CONTROLS D-13, yorisoi 2.103.0). An app left out gets channels that
   * use them only with a version no app has. Changed here as app versions ship.
   */
  appControlsVersions: Record<string, number>;
  /**
   * By app id: the first version (versionCode) that reads material about a town, river or road and takes more than 10
   * collections a channel (platform REQ-AREA-MATERIALS D-14). An app left out gets such collections and channels only
   * with a version no app has. Changed here as app versions ship.
   */
  appAreaMaterialVersions: Record<string, number>;
  /**
   * By app id: the first version (versionCode) that takes a `guide/focus` over 1,000 characters (platform
   * API-CHANNEL-PACKAGE, yorisoi 2.149.0). An app left out gets such channels only with a version no app has.
   * Changed here as app versions ship.
   */
  appLongFocusVersions: Record<string, number>;
  /**
   * Whether the studio stack (`YorisoiLocalMaterials-<env>`, DES-013) is deployed in this account: the console
   * then reads its table, intake bucket and check function from Parameter Store (K-2), and must be
   * deployed after it.
   */
  localMaterials: boolean;
  /**
   * Whether the spot tiles' stack (`YorisoiSpotTiles-<env>`) is deployed in this account: the console then
   * delivers the ledger and the exclusion list into its bucket (DES-015 W-12), reading its bucket and
   * CloudFront from Parameter Store, and must be deployed after it.
   */
  spotTiles: boolean;
  /** What this environment pays for (see docs/operations/cost.md). Production keeps every protection. */
  cost: {
    /** AWS WAF on the user pool (ARCH-001 A-18): about 7 USD a month. */
    waf: boolean;
    /** DynamoDB point-in-time recovery. */
    pointInTimeRecovery: boolean;
    /** Days to keep Lambda logs; undefined keeps them forever. */
    logRetentionDays?: 14;
    /**
     * Where the key of list cursors comes from: a Secrets Manager secret (0.4 USD a month), or a
     * random value made at synthesis and passed in the environment (cursors expire on each deploy).
     */
    cursorKey: 'secret' | 'environment';
    /** A monthly AWS Budgets alert on the costs tagged with this project. */
    budget?: { monthlyUsd: number; email: string };
  };
}

export const configs: Record<EnvConfig['name'], Omit<EnvConfig, 'rootPublicKey'>> = {
  dev: {
    name: 'dev',
    region: 'ap-northeast-1',
    providerName: 'SanpoGuide チャンネル（開発）',
    signingKeyIds: ['k-2026-10'],
    contact: 'duwenji@gmail.com',
    // No sending domain in development: the notices are recorded, not sent.
    notify: { mode: 'log' },
    // SanpoGuide versionCode 1 shows stage 0 and 1 (text and images); audio and video wait.
    // CycleGuide reads out a cue's text from versionCode 7 (1.4.0, F-32; images are passed over).
    // TabiGuide shows stage 0 and 1 from its first version, as SanpoGuide.
    appStageVersions: {
      sanpoguide: { 0: 1, 1: 1, 2: 9999, 3: 9999 },
      cycleguide: { 0: 1, 1: 7, 2: 9999, 3: 9999 },
      tabiguide: { 0: 1, 1: 1, 2: 9999, 3: 9999 },
    },
    // The first versions that read large collections (platform MATERIALS D-60, yorisoi 2.100.0).
    appLargeCollectionVersions: { sanpoguide: 34, cycleguide: 33, tabiguide: 2 },
    // The next versions, with yorisoi 2.103.0 (platform REQ-CHANNEL-CONTROLS): tried in development before they ship.
    appControlsVersions: { sanpoguide: 35, cycleguide: 35, tabiguide: 3 },
    // The next versions (platform REQ-AREA-MATERIALS): older apps see channels using it as needing an update.
    appAreaMaterialVersions: { sanpoguide: 39, cycleguide: 38, tabiguide: 7 },
    // The next versions, with yorisoi 2.149.0 (platform API-CHANNEL-PACKAGE): tried in development before they ship.
    appLongFocusVersions: { sanpoguide: 54, cycleguide: 52, tabiguide: 22 },
    localMaterials: true,
    spotTiles: true,
    // Development keeps cost to the minimum.
    cost: {
      waf: false,
      pointInTimeRecovery: false,
      logRetentionDays: 14,
      cursorKey: 'environment',
      budget: { monthlyUsd: 5, email: 'tofumiyoshi@gmail.com' },
    },
  },
  prod: {
    name: 'prod',
    region: 'ap-northeast-1',
    publicDomainName: 'channels.yorisoi-guide.com',
    consoleDomainName: 'console.yorisoi-guide.com',
    providerName: 'Yorisoi 公式チャンネル',
    signingKeyIds: ['k-2026-12'],
    // ARCH-001 A-25: reports and rights claims come to the domain, forwarded to Gmail (P-14).
    contact: 'contact@yorisoi-guide.com',
    // The domain is verified in SES and out of the sandbox (ARCH-001 A-25, DES-006 J-12).
    notify: { mode: 'ses', from: 'noreply@yorisoi-guide.com' },
    // SanpoGuide versionCode 1 shows stage 0 and 1 (text and images); audio and video wait.
    // CycleGuide reads out a cue's text from versionCode 7 (1.4.0, F-32; images are passed over).
    // TabiGuide shows stage 0 and 1 from its first version, as SanpoGuide.
    appStageVersions: {
      sanpoguide: { 0: 1, 1: 1, 2: 9999, 3: 9999 },
      cycleguide: { 0: 1, 1: 7, 2: 9999, 3: 9999 },
      tabiguide: { 0: 1, 1: 1, 2: 9999, 3: 9999 },
    },
    // The first versions that read large collections (platform MATERIALS D-60, yorisoi 2.100.0).
    appLargeCollectionVersions: { sanpoguide: 34, cycleguide: 33, tabiguide: 2 },
    // The versions handed out with them (platform REQ-CHANNEL-CONTROLS). SanpoGuide and TabiGuide from the ones that also
    // say a cue passed during a talk (F-9a, yorisoi 2.103.2), which channels without the workarounds rely on.
    appControlsVersions: { sanpoguide: 36, cycleguide: 35, tabiguide: 4 },
    // The next versions (platform REQ-AREA-MATERIALS): older apps see channels using it as needing an update.
    appAreaMaterialVersions: { sanpoguide: 39, cycleguide: 38, tabiguide: 7 },
    // The versions that ship yorisoi 2.149.0 (platform API-CHANNEL-PACKAGE).
    appLongFocusVersions: { sanpoguide: 54, cycleguide: 52, tabiguide: 22 },
    localMaterials: true,
    spotTiles: true,
    cost: { waf: true, pointInTimeRecovery: true, cursorKey: 'secret' },
    // ARCH-001 A-27.
    alarmEmail: 'alerts@yorisoi-guide.com',
  },
};
