import { createSign } from 'node:crypto';

/** A Google Cloud service account key (the JSON file), as kept in Secrets Manager. */
export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** An access token for one scope, signing in as the service account (OAuth 2.0 JWT bearer). */
export class GoogleAuth {
  private access?: { token: string; until: number };

  constructor(
    private readonly account: ServiceAccount,
    private readonly scope: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async token(): Promise<string> {
    const now = Date.now();
    if (this.access && this.access.until > now + 60_000) return this.access.token;
    const tokenUri = this.account.token_uri ?? 'https://oauth2.googleapis.com/token';
    const iat = Math.floor(now / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iss: this.account.client_email, scope: this.scope, aud: tokenUri, iat, exp: iat + 3600 })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.account.private_key, 'base64url');
    const res = await this.fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
    });
    if (!res.ok) throw new Error(`Google sign-in failed: ${res.status}`);
    const out = (await res.json()) as { access_token: string; expires_in: number };
    this.access = { token: out.access_token, until: now + out.expires_in * 1000 };
    return out.access_token;
  }
}
