import {
  buildAuthorizeUrl,
  ProviderHttpError,
  toTokenSet,
  type AdapterDeps,
  type ProviderAdapter,
  type RawTokenResponse,
} from './types.js';

const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const TOKEN = 'https://github.com/login/oauth/access_token';
const API = 'https://api.github.com';

/**
 * GitHub is an OAuth App rather than a GitHub App: only OAuth app tokens can generate a
 * repository from a template into a user's account (design.md decision 2).
 *
 * Tokens expire when the app has expiring user authorization enabled, which is the default for
 * apps created now: the access token lives 8 hours, the refresh token about 6 months, and the
 * refresh token **rotates** on every use - storing the new one is not optional, losing it means
 * the user has to reconnect. An older app without that setting returns neither an expiry nor a
 * refresh token, which this adapter also handles.
 */
export function createGithubAdapter({ fetch }: AdapterDeps): ProviderAdapter {
  return {
    id: 'github',
    scopes: ['repo', 'read:packages', 'read:user'],
    usesPkce: false,
    consentPreview: [
      'Create a private repository in your account from the zerotomvp template',
      'Store the build secrets the delivery workflow needs',
      'Let your hosting pull the container image the workflow publishes',
    ],

    authorizeUrl(client, params) {
      return buildAuthorizeUrl(AUTHORIZE, client, params, {
        scopes: this.scopes,
        pkce: false,
        challenge: '',
      });
    },

    async exchangeCode(client, { code }) {
      const response = await fetch(TOKEN, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: client.clientId,
          client_secret: client.clientSecret,
          code,
          redirect_uri: client.redirectUri,
        }),
      });
      const raw = (await response.json()) as RawTokenResponse;
      return toTokenSet('github', raw);
    },

    async refresh(client, refreshToken) {
      const response = await fetch(TOKEN, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: client.clientId,
          client_secret: client.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
      });
      return toTokenSet('github', (await response.json()) as RawTokenResponse);
    },

    async identify(accessToken) {
      const response = await fetch(`${API}/user`, {
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json' },
      });
      if (!response.ok) {
        throw new ProviderHttpError('github', response.status, await response.text());
      }
      const user = (await response.json()) as {
        id: number;
        login: string;
        avatar_url?: string;
      };
      return { ref: String(user.id), label: user.login, avatarUrl: user.avatar_url ?? null };
    },

    async checkAccess(accessToken) {
      const response = await fetch(`${API}/user`, {
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json' },
      });
      if (!response.ok) return { ok: false, missing: 'read:user' };
      // GitHub reports the granted scopes on every response, so no extra call is needed.
      const granted = (response.headers.get('x-oauth-scopes') ?? '')
        .split(/[\s,]+/)
        .filter(Boolean);
      for (const required of ['repo', 'read:packages']) {
        if (!granted.includes(required)) return { ok: false, missing: required };
      }
      return { ok: true };
    },
  } satisfies ProviderAdapter & { scopes: readonly string[] };
}
