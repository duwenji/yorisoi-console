import { GoogleAuth, type ServiceAccount } from './google.js';

/**
 * Google Play's subscriptions for the relay (platform API-AI-RELAY R-15, R-20): one purchase token read
 * with the Google Play Developer API, and acknowledged when it isn't yet.
 */

/** What the relay needs of one subscription purchase. */
export interface PurchaseCheck {
  /** Active or in its grace period (R-15). */
  active: boolean;
  productIds: string[];
  /** The latest expiry of its line items. */
  expiresAt?: string;
  acknowledged: boolean;
  /** Bought by a license tester (R-19). */
  test: boolean;
}

/** The parts of `SubscriptionPurchaseV2` the relay reads. */
export interface SubscriptionPurchaseV2 {
  subscriptionState?: string;
  acknowledgementState?: string;
  lineItems?: { productId?: string; expiryTime?: string }[];
  testPurchase?: object;
}

export function readPurchase(p: SubscriptionPurchaseV2): PurchaseCheck {
  const items = p.lineItems ?? [];
  const expiries = items.map((i) => i.expiryTime).filter((t): t is string => typeof t === 'string').sort();
  return {
    active: p.subscriptionState === 'SUBSCRIPTION_STATE_ACTIVE' || p.subscriptionState === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
    productIds: items.map((i) => i.productId).filter((id): id is string => typeof id === 'string'),
    ...(expiries.length ? { expiresAt: new Date(expiries.at(-1)!).toISOString() } : {}),
    acknowledged: p.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    test: p.testPurchase !== undefined,
  };
}

const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

export class PlayBilling {
  private readonly auth: GoogleAuth;

  constructor(
    account: ServiceAccount,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.auth = new GoogleAuth(account, SCOPE, fetchFn);
  }

  /** The purchase, or undefined when Google doesn't know the token for this app. */
  async check(packageName: string, purchaseToken: string): Promise<PurchaseCheck | undefined> {
    const res = await this.fetchFn(`${BASE}/${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`, {
      headers: { authorization: `Bearer ${await this.auth.token()}` },
    });
    if (res.status === 400 || res.status === 404 || res.status === 410) return undefined;
    if (!res.ok) throw new Error(`Play Developer API failed: ${res.status}`);
    return readPurchase((await res.json()) as SubscriptionPurchaseV2);
  }

  /** Acknowledges it, so Google doesn't refund it after 3 days (R-15). */
  async acknowledge(packageName: string, productId: string, purchaseToken: string): Promise<void> {
    const res = await this.fetchFn(
      `${BASE}/${encodeURIComponent(packageName)}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`,
      { method: 'POST', headers: { authorization: `Bearer ${await this.auth.token()}`, 'content-type': 'application/json' }, body: '{}' },
    );
    if (!res.ok) throw new Error(`Play Developer API acknowledge failed: ${res.status}`);
  }
}
