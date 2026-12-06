/** Settings of the spot tiles in one account (platform API-SPOT-TILES). */
export interface TilesConfig {
  name: 'dev' | 'prod';
  /** Optional: when set, the stack is pinned to this account. */
  account?: string;
  region: 'ap-northeast-1';
  /** When the weekly batch runs, in Japan time (S-5). Geofabrik's extract of the day is out by then. */
  schedule: { weekDay: string; hour: string };
  /**
   * The Geofabrik extract the tiles are made from (its path, as `asia/japan`). Development makes Kanto's only, a fifth of
   * Japan's, which is enough to try the apps in Tokyo and Kamakura; production makes Japan's.
   */
  extract: string;
  /** The Fargate task of the batch: Japan's extract is about 2GB, and the batch keeps the tiles in memory. */
  cpu: number;
  memoryMiB: number;
  diskGiB: number;
  /** Production keeps the tiles when the stack is deleted; development deletes them. */
  retainTiles: boolean;
  /** Where alarms go. */
  alarmEmail?: string;
  /** The name it answers at in production (ARCH-001 A-24); development uses the AWS names. */
  domainName?: string;
}

export const tilesConfigs: Record<TilesConfig['name'], TilesConfig> = {
  dev: {
    name: 'dev',
    region: 'ap-northeast-1',
    schedule: { weekDay: 'WED', hour: '3' },
    extract: 'asia/japan/kanto',
    cpu: 4096,
    memoryMiB: 16384,
    diskGiB: 40,
    retainTiles: false,
    alarmEmail: 'tofumiyoshi@gmail.com',
  },
  prod: {
    name: 'prod',
    region: 'ap-northeast-1',
    domainName: 'tiles.yorisoi-guide.com',
    schedule: { weekDay: 'WED', hour: '3' },
    extract: 'asia/japan',
    cpu: 4096,
    memoryMiB: 16384,
    diskGiB: 40,
    retainTiles: true,
    // ARCH-001 A-27.
    alarmEmail: 'alerts@yorisoi-guide.com',
  },
};
