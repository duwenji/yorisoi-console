import { GoogleAuth, type ServiceAccount } from './google.js';

export type { ServiceAccount } from './google.js';

/**
 * Play Integrity for the relay (platform API-AI-RELAY AR-3): the app's Standard request token,
 * decoded by Google with the operator's service account, and the verdicts the relay needs.
 */

/** The decoded payload (`tokenPayloadExternal`), as far as the relay reads it. */
export interface IntegrityPayload {
  requestDetails?: { requestPackageName?: string; requestHash?: string; timestampMillis?: string };
  appIntegrity?: { appRecognitionVerdict?: string; packageName?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

const MAX_AGE_MS = 5 * 60 * 1000;

/** Why the verdict doesn't pass, or undefined when it does. */
export function checkVerdict(payload: IntegrityPayload, expect: { packageName: string; requestHash: string; now: Date }): string | undefined {
  const request = payload.requestDetails;
  if (request?.requestPackageName !== expect.packageName) return 'package';
  if (request.requestHash !== expect.requestHash) return 'request_hash';
  const age = expect.now.getTime() - Number(request.timestampMillis);
  if (!Number.isFinite(age) || age < -MAX_AGE_MS || age > MAX_AGE_MS) return 'stale';
  if (payload.appIntegrity?.packageName !== expect.packageName) return 'app_package';
  if (payload.appIntegrity.appRecognitionVerdict !== 'PLAY_RECOGNIZED') return 'app';
  if (!payload.deviceIntegrity?.deviceRecognitionVerdict?.includes('MEETS_DEVICE_INTEGRITY')) return 'device';
  return undefined;
}

const SCOPE = 'https://www.googleapis.com/auth/playintegrity';

/** Decodes tokens with Google's API, signing in as the service account (OAuth 2.0 JWT bearer). */
export class PlayIntegrity {
  private readonly auth: GoogleAuth;

  constructor(
    account: ServiceAccount,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.auth = new GoogleAuth(account, SCOPE, fetchFn);
  }

  /** The verdict, or why it doesn't pass; a token Google can't decode doesn't pass. */
  async verify(token: string, expect: { packageName: string; requestHash: string; now: Date }): Promise<string | undefined> {
    const res = await this.fetchFn(`https://playintegrity.googleapis.com/v1/${encodeURIComponent(expect.packageName)}:decodeIntegrityToken`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.auth.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ integrity_token: token }),
    });
    if (res.status === 400) return 'undecodable';
    if (!res.ok) throw new Error(`Play Integrity failed: ${res.status}`);
    const out = (await res.json()) as { tokenPayloadExternal?: IntegrityPayload };
    return checkVerdict(out.tokenPayloadExternal ?? {}, expect);
  }
}
