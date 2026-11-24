import { describe, expect, it } from 'vitest';
import { PlayBilling, readPurchase } from '../src/relay/play-billing.js';
import { parseAccount } from '../src/relay/aws.js';
import { generateKeyPairSync } from 'node:crypto';

describe('readPurchase (API-AI-RELAY R-15)', () => {
  it('is active in its grace period, with the latest expiry and a tester’s mark', () => {
    expect(
      readPurchase({
        subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
        acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
        lineItems: [
          { productId: 'plus', expiryTime: '2026-12-01T00:00:00Z' },
          { productId: 'plus', expiryTime: '2026-12-24T03:00:00.123Z' },
        ],
        testPurchase: {},
      }),
    ).toEqual({ active: true, productIds: ['plus', 'plus'], expiresAt: '2026-12-24T03:00:00.123Z', acknowledged: false, test: true });
  });

  it('is not active when on hold, paused, canceled into expiry or expired', () => {
    for (const state of ['SUBSCRIPTION_STATE_ON_HOLD', 'SUBSCRIPTION_STATE_PAUSED', 'SUBSCRIPTION_STATE_EXPIRED', 'SUBSCRIPTION_STATE_PENDING', undefined]) {
      expect(readPurchase({ subscriptionState: state }).active).toBe(false);
    }
    expect(readPurchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' }).active).toBe(false);
  });
});

describe('PlayBilling', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = { client_email: 'relay@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };

  it('reads the token with the Developer API and acknowledges it', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }));
      if (url.includes(':acknowledge')) return new Response('{}');
      if (url.endsWith('/tokens/unknown')) return new Response('{}', { status: 400 });
      return new Response(JSON.stringify({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{ productId: 'plus', expiryTime: '2026-12-24T03:00:00Z' }] }));
    }) as typeof fetch;
    const billing = new PlayBilling(account, fetchFn);
    expect(await billing.check('io.github.duwenji.yorisoi.sanpoguide', 'pt')).toMatchObject({ active: true, productIds: ['plus'] });
    expect(await billing.check('io.github.duwenji.yorisoi.sanpoguide', 'unknown')).toBeUndefined();
    await billing.acknowledge('io.github.duwenji.yorisoi.sanpoguide', 'plus', 'pt');
    expect(seen).toEqual([
      'POST https://oauth2.googleapis.com/token',
      'GET https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.github.duwenji.yorisoi.sanpoguide/purchases/subscriptionsv2/tokens/pt',
      'GET https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.github.duwenji.yorisoi.sanpoguide/purchases/subscriptionsv2/tokens/unknown',
      'POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.github.duwenji.yorisoi.sanpoguide/purchases/subscriptions/plus/tokens/pt:acknowledge',
    ]);
  });
});

describe('parseAccount (R-20)', () => {
  it('takes a service account key and nothing else', () => {
    expect(parseAccount('{"client_email":"a@b","private_key":"k","token_uri":"t"}')).toMatchObject({ client_email: 'a@b' });
    // What the CLI stores when `file:` is given without `//` in PowerShell: the path as text.
    expect(parseAccount('file:C:\Dev\apps\secrets\key.json')).toBeUndefined();
    expect(parseAccount('{"type":"service_account"}')).toBeUndefined();
  });
});
