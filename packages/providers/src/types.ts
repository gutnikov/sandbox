import type { ProviderId } from '@zerotomvp/contract';

/** The platform's OAuth client for one provider, plus the redirect it registered. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface TokenSet {
  accessToken: string;
  /** Null when the provider issues no refresh token, as GitHub does. */
  refreshToken: string | null;
  /** Null when the provider reports no expiry, as GitHub does. */
  expiresAt: Date | null;
  /** Scopes the provider reported granting. Empty when it reports none, as Supabase does. */
  grantedScopes: string[];
}

/** Who the credential belongs to on the provider's side. */
export interface ProviderAccount {
  /** Stable identifier used to refuse a reconnect from a different account. */
  ref: string;
  /** Human label for the provider card. */
  label: string;
  /** Optional avatar, used when the provider also serves as the platform identity. */
  avatarUrl?: string | null;
}

export interface AuthorizeParams {
  state: string;
  codeVerifier: string;
}

/** Result of checking that the granted access is actually enough to provision. */
export type AccessCheck = { ok: true } | { ok: false; missing: string };

export interface ProviderAdapter {
  readonly id: ProviderId;
  /** Scopes requested at authorization time. Empty when the provider fixes them on the client. */
  readonly scopes: readonly string[];
  readonly usesPkce: boolean;
  /** What the platform will create on this provider, shown before the redirect. */
  readonly consentPreview: readonly string[];

  authorizeUrl(client: OAuthClient, params: AuthorizeParams): string;
  exchangeCode(
    client: OAuthClient,
    args: { code: string; codeVerifier: string },
  ): Promise<TokenSet>;
  refresh(client: OAuthClient, refreshToken: string): Promise<TokenSet>;
  identify(accessToken: string): Promise<ProviderAccount>;
  /**
   * Confirms the token can do what provisioning needs. Providers that do not report granted
   * scopes - Supabase reports none at all - can only be checked by calling a real endpoint,
   * so this runs at connect time rather than letting a missing scope surface mid-provisioning.
   */
  checkAccess(accessToken: string): Promise<AccessCheck>;
  /**
   * Whether a reconnect authorized the same account as before. Defaults to equality; providers
   * whose identity is a set rather than an id override it.
   */
  accountMatches?(previousRef: string, currentRef: string): boolean;
}

export function accountsMatch(
  adapter: Pick<ProviderAdapter, 'accountMatches'>,
  previousRef: string,
  currentRef: string,
): boolean {
  return adapter.accountMatches
    ? adapter.accountMatches(previousRef, currentRef)
    : previousRef === currentRef;
}

export interface AdapterDeps {
  fetch: typeof globalThis.fetch;
}

export class ProviderHttpError extends Error {
  constructor(
    readonly provider: ProviderId,
    readonly status: number,
    readonly body: string,
  ) {
    // The body is kept in the message because it is what makes a provider failure debuggable;
    // the log redactor strips anything credential-shaped before it is stored or shown.
    super(`${provider} responded ${status}: ${body.slice(0, 200)}`);
    this.name = 'ProviderHttpError';
  }
}

/** Providers disagree on shape but agree on these fields. */
export interface RawTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

export function toTokenSet(provider: ProviderId, raw: RawTokenResponse): TokenSet {
  if (!raw.access_token) {
    throw new ProviderHttpError(provider, 400, raw.error_description ?? raw.error ?? 'no token');
  }
  return {
    accessToken: raw.access_token,
    refreshToken: raw.refresh_token ?? null,
    expiresAt: raw.expires_in ? new Date(Date.now() + raw.expires_in * 1000) : null,
    // GitHub separates with commas, everyone else with spaces.
    grantedScopes: raw.scope ? raw.scope.split(/[\s,]+/).filter(Boolean) : [],
  };
}

export function basicAuth(client: OAuthClient): string {
  return `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`;
}

export function buildAuthorizeUrl(
  endpoint: string,
  client: OAuthClient,
  params: AuthorizeParams,
  options: { scopes: readonly string[]; pkce: boolean; challenge: string },
): string {
  const url = new URL(endpoint);
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', client.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', params.state);
  if (options.scopes.length) url.searchParams.set('scope', options.scopes.join(' '));
  if (options.pkce) {
    url.searchParams.set('code_challenge', options.challenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}
