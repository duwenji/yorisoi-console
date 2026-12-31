import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { appsFor, KNOWN_APPS, NO_APP_VERSION, type KnownApp, type SignedDocument } from '@yorisoi-console/protocol';
import type { Trigger } from '../publish/ports.js';
import { fail, type Caller } from './http.js';
import { ulid, type CursorCodec } from './util.js';

/** Everything the console API needs from outside; tests give DynamoDB Local and fakes. */
export interface Deps {
  db: DynamoDBDocumentClient;
  table: string;
  now: () => Date;
  cursors: CursorCodec;
  /** The provider's root public key (base64url), pinned in the configuration (ARCH-001 A-9). */
  rootPublicKey: string;
  /** Reads a KMS key's public key (DER SubjectPublicKeyInfo) and key spec. */
  kmsPublicKey: (keyArn: string) => Promise<{ keySpec: string | undefined; publicKey: Uint8Array }>;
  /** Starts the publisher without waiting for it (ARCH-001 A-10). */
  requestPublish: (trigger: Trigger) => Promise<void>;
  /** A presigned S3 POST into the intake bucket; S3 enforces the size (API-001 C-10). */
  presignUpload: (key: string, contentType: string, maxBytes: number) => Promise<{ url: string; fields: Record<string, string> }>;
  /** Moves an intake object under `archive/`, where it expires after 90 days (DM-001 M-4). */
  archiveUpload: (key: string) => Promise<void>;
  /** Deletes the Cognito user (API-001 C-4, leaving). */
  deleteUser: (sub: string) => Promise<void>;
  /** Copies a package from the intake bucket to the public `trial/{sha256}.zip` (7 days) and returns its URL (ARCH-001 A-13). */
  publishTrial: (intakeKey: string, sha256: string) => Promise<string>;
  /** The public URL of an approved package. */
  packageUrl: (sha256: string) => string;
  /** Signs a document with the active signing key in KMS (ARCH-001 A-8). */
  signDocument: (content: object) => Promise<SignedDocument>;
  /** Reads an uploaded file from the intake bucket. */
  readUpload: (key: string) => Promise<Uint8Array>;
  /** A short-lived URL to download an uploaded file (5 minutes). */
  presignDownload: (key: string) => Promise<string>;
  /** Reads and writes the records bucket (review samples, DM-001 M-13). */
  readRecord: (key: string) => Promise<string | undefined>;
  writeRecord: (key: string, body: string) => Promise<void>;
  /** Copies an approved package and icon to the public bucket (`pkg/`, `icons/`) and returns their URLs. */
  publishApproved: (files: { packageKey: string; packageSha256: string; iconKey: string; iconSha256: string }) => Promise<{ packageUrl: string; iconUrl: string }>;
  /** Queues an email to the publisher (ARCH-001 A-19); the notification Lambda sends it. */
  notify: (notice: Notice) => Promise<void>;
  /** Copies an approved collection package to the public `col/{sha256}.zip` and returns its URL (DES-008 K-4). */
  publishCollection: (packageKey: string, sha256: string) => Promise<string>;
  /** The apps of the ecosystem the console knows (DES-011 N-4), by app id. */
  apps: Record<string, AppEntry>;
  /** The studio's table, intake and check (DES-013 K-2); absent where the studio isn't deployed. */
  local?: LocalDeps;
  /** Drafts and the files to start one from (DES-014). */
  drafts: DraftDeps;
  /** The spot tiles' bucket, where the ledger and the exclusion list are delivered (DES-015 W-12); absent where it isn't deployed. */
  webSources?: WebSourcesDeps;
  /** The operator's songs in the spot tiles' bucket (platform API-SONGS); absent where the tiles aren't deployed. */
  songs?: SongsDeps;
  /** The preparer's samples for the review (DES-016); absent where the AgentSamples Lambda isn't deployed. */
  agentSamples?: AgentSamplesDeps;
  /** The ties of spots to articles the relay made by place (platform REQ-SPOT-REFERENCES F-37); absent without the spot tiles. */
  refsOnRequest?: RefsOnRequestDeps;
}

/** What the list of ties uses (F-37): the tiles stack's records and its function. */
export interface RefsOnRequestDeps {
  /** Each tile's `_state/refs-on-request/{geohash}.json`, by tile. */
  list: () => Promise<Record<string, { spots?: Record<string, import('./refs-on-request.js').RefsRecord> }>>;
  /** Takes a tie out with the tiles stack's function (`on_request.remove`). */
  remove: (tile: string, spot: string) => Promise<void>;
}

/** What the preparer's samples use (DES-016 G-1・G-8): the AgentSamples Lambda and the records bucket's `agent-samples/`. */
export interface AgentSamplesDeps {
  /** Starts the AgentSamples Lambda without waiting, for a run already recorded as running. */
  invoke: (event: { channelId: string; submissionId: string; runId: string }) => Promise<void>;
  /** The keys in the records bucket under [prefix]. */
  listRecords: (prefix: string) => Promise<string[]>;
}

/** What the ledger and the exclusion list use of the spot tiles' stack (DES-015 W-12). */
export interface WebSourcesDeps {
  /** The batch's candidates for a prefecture (`_state/ledger-candidates/{pp}.json`), or undefined. */
  readCandidates: (pp: string) => Promise<string | undefined>;
  /** Puts a delivered file (`web-sources/{pp}.json`, `web-exclusion.json`). */
  put: (key: string, body: string) => Promise<void>;
  /** Invalidates the delivered paths in the spot tiles' CloudFront. */
  invalidate: (paths: string[]) => Promise<void>;
}

/** What the choice of a cue's song uses: the catalog delivered now, and its sounds. */
export interface SongsDeps {
  /** `songs/v1/catalog.json`, or undefined before one was delivered. */
  readCatalog: () => Promise<string | undefined>;
  /** A short-lived URL of a sound under `songs/v1/audio/` (an hour: the editor stays open). */
  presign: (file: string) => Promise<string>;
}

/** What the drafts use (DES-014 R-4・R-12・R-18): the intake bucket's `drafts/`, and the machine review. */
export interface DraftDeps {
  put: (key: string, bytes: Uint8Array) => Promise<void>;
  get: (key: string) => Promise<Uint8Array>;
  remove: (key: string) => Promise<void>;
  /** Whether an uploaded file is still in the intake bucket (settled ones go after 90 days, DM-001 M-4). */
  uploadExists: (key: string) => Promise<boolean>;
  /** A short-lived URL to download an approved file from the public bucket (5 minutes). */
  presignPublic: (key: string) => Promise<string>;
  /** Starts the machine review of a saved draft without waiting (R-18). */
  invokeCheck: (event: { kind: 'channel' | 'collection'; id: string }) => Promise<void>;
}

/** What the console uses of the studio stack (DES-013 K-2, K-16). */
export interface LocalDeps {
  table: string;
  /** A presigned S3 POST into the studio's intake bucket, for one studio's audio. */
  presignAudio: (key: string, maxBytes: number) => Promise<{ url: string; fields: Record<string, string> }>;
  /** Starts the studio check's Lambda without waiting: a check, or going up after an appeal. */
  invokeCheck: (event: { check: string } | { publish: string }) => Promise<void>;
}

/**
 * An app of the ecosystem (DES-011 N-4): what it is (`KNOWN_APPS`), and the version (versionCode)
 * that first shows each app stage of material (API-001 C-21), from the configuration.
 */
export interface AppEntry extends KnownApp {
  stageVersions: Record<number, number>;
  /** The first version that reads a collection over 2MB from a file, and more than 5 collections (platform MATERIALS D-60). */
  largeCollectionsVersion: number;
  /** The first version that reads a channel's `spots.skip` ids, cue `activities` and a point's AI guide (platform REQ-CHANNEL-CONTROLS D-13). */
  controlsVersion: number;
  /** The first version that reads material about an area and more than 10 collections (platform REQ-AREA-MATERIALS D-14). */
  areaVersion: number;
  /** The first version that takes a `guide/focus` over 1,000 characters (platform API-CHANNEL-PACKAGE). */
  longFocusVersion: number;
}

/** The versions until configured: SanpoGuide shows stage 0 and 1 (text and images) from versionCode 1. */
export const DEFAULT_STAGE_VERSIONS: Record<string, Record<number, number>> = {
  sanpoguide: { 0: 1, 1: 1, 2: NO_APP_VERSION, 3: NO_APP_VERSION },
  cycleguide: { 0: 1, 1: NO_APP_VERSION, 2: NO_APP_VERSION, 3: NO_APP_VERSION },
  tabiguide: { 0: 1, 1: 1, 2: NO_APP_VERSION, 3: NO_APP_VERSION },
};

/** The known apps with their configured versions; an app without them shows no material yet. */
export function appsWith(
  stageVersions: Record<string, Record<number, number>>, largeCollectionsVersions: Record<string, number> = {},
  controlsVersions: Record<string, number> = {}, areaVersions: Record<string, number> = {}, longFocusVersions: Record<string, number> = {},
): Record<string, AppEntry> {
  return Object.fromEntries(Object.entries(KNOWN_APPS).map(([id, app]) => [id, {
    ...app, stageVersions: stageVersions[id] ?? { 0: 1 }, largeCollectionsVersion: largeCollectionsVersions[id] ?? NO_APP_VERSION,
    controlsVersion: controlsVersions[id] ?? NO_APP_VERSION, areaVersion: areaVersions[id] ?? NO_APP_VERSION,
    longFocusVersion: longFocusVersions[id] ?? NO_APP_VERSION,
  }]));
}

export const DEFAULT_APPS: Record<string, AppEntry> = appsWith(DEFAULT_STAGE_VERSIONS);

/**
 * The version [app] needs for a stage, for large collections when [large] (platform MATERIALS D-60), for what
 * older apps don't read when [controls] (platform REQ-CHANNEL-CONTROLS D-13), for material about an area or more
 * than 10 collections when [area] (platform REQ-AREA-MATERIALS D-14), and for a `guide/focus` longer than older apps
 * take when [longFocus] (platform API-CHANNEL-PACKAGE).
 */
function neededVersion(app: AppEntry, stage: number, large: boolean, controls = false, area = false, longFocus = false): number {
  return Math.max(
    stageVersion(app, stage), large ? app.largeCollectionsVersion : 0, controls ? app.controlsVersion : 0, area ? app.areaVersion : 0,
    longFocus ? app.longFocusVersion : 0,
  );
}

/** The version [app] needs for an app stage; a stage it doesn't show yet needs a version no app has. */
function stageVersion(app: AppEntry, stage: number): number {
  return app.stageVersions[stage] ?? NO_APP_VERSION;
}

/**
 * `minAppVersions` of a channel (DES-011 N-5): the apps it is for (its activities) that implement
 * what it requires, each with the version its stage needs.
 */
export function channelMinVersions(
  deps: Pick<Deps, 'apps'>, stage: number, activities: string[], requires: string[], large = false, controls = false, area = false,
  longFocus = false,
): Record<string, number> {
  return Object.fromEntries(appsFor(activities, requires, deps.apps).map((id) => [id, neededVersion(deps.apps[id]!, stage, large, controls, area, longFocus)]));
}

/** `minAppVersions` of a collection (DES-011 N-5): the apps its `grants.apps` names, or every app. */
export function collectionMinVersions(
  deps: Pick<Deps, 'apps'>, stage: number, apps: string[] | undefined, large = false, area = false,
): Record<string, number> {
  return Object.fromEntries(Object.entries(deps.apps)
    .filter(([id]) => apps === undefined || apps.includes(id))
    .map(([id, app]) => [id, neededVersion(app, stage, large, false, area)]));
}

/** What happened, for the publisher's email (API-001 C-14). No samples, operator ids or tokens. */
export interface Notice {
  /** Identifies the notice, so a redelivered message is sent only once (CV-13). */
  noticeId: string;
  event:
    | 'submission.approved' | 'submission.returned' | 'submission.rejected' | 'channel.revoked' | 'transfer.approved' | 'transfer.rejected'
    // To the producer (API-001 C-20).
    | 'collection.approved' | 'collection.returned' | 'collection.rejected' | 'collection.revoked' | 'collection.external_failed'
    // To the publishers of the channels that use the collection (API-001 C-20, D-18).
    | 'collection.updated' | 'collection.revoked_used' | 'collection.grants_narrowed'
    // The studio (DES-013 K-15, K-17).
    | 'studio.approved' | 'studio.declined' | 'studio.suspended' | 'studio.revoked' | 'studio.published' | 'studio.rejected' | 'studio.removed' | 'studio.restored'
    | 'studio.renamed' | 'studio.rename_declined'
    // Reports stopped it; the event comes from the local materials stack (DES-013 K-20).
    | 'studio.reported';
  publisherId: string;
  channelId?: string;
  collectionId?: string;
  submissionId?: string;
  version?: number;
  transferId?: string;
  studioId?: string;
  /** The operator's message or reason, shown to the publisher. */
  message?: string;
  findings?: { item: string; detail: string }[];
  /** Pending submissions a transfer returned. */
  returned?: number;
}

/**
 * Queues a notice after the change is written. A failure is logged and never fails the operation
 * (API-001 C-14): the change already happened.
 */
export async function notifyAfter(deps: Deps, notice: Omit<Notice, 'noticeId'>): Promise<void> {
  try {
    await deps.notify({ noticeId: ulid(deps.now().getTime()), ...notice });
  } catch (e) {
    console.error(JSON.stringify({ notice: notice.event, publisherId: notice.publisherId, error: e instanceof Error ? e.message : String(e) }));
  }
}

/** One entry of the audit log, written in the same transaction as the change (DM-001 AUDIT, DV-10). */
export function auditItem(
  deps: Pick<Deps, 'table' | 'now'>,
  caller: Caller,
  entry: { action: string; target: string; reason?: string; detail?: Record<string, unknown> },
) {
  const at = deps.now().toISOString();
  const eventId = ulid(deps.now().getTime());
  const actorRole = caller.roles.includes('operator') ? 'operator' : caller.roles.includes('publisher') ? 'publisher' : 'system';
  return {
    Put: {
      TableName: deps.table,
      Item: {
        PK: `AUDIT#${at.slice(0, 7)}`,
        SK: `${at}#${eventId}`,
        GSI1PK: `TARGET#${entry.target}`,
        GSI1SK: at,
        type: 'audit',
        eventId,
        at,
        actorSub: caller.sub,
        actorRole,
        action: entry.action,
        target: entry.target,
        ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.detail ? { detail: entry.detail } : {}),
      },
    },
  };
}

/** A conditional write lost to a concurrent one: the client should re-read (412). */
export async function guarded<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException || e instanceof TransactionCanceledException) {
      return fail('precondition_failed', 'changed by someone else; read it again');
    }
    throw e;
  }
}
