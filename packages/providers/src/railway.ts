import {
  basicAuth,
  buildAuthorizeUrl,
  ProviderHttpError,
  toTokenSet,
  type AdapterDeps,
  type OAuthClient,
  type ProviderAdapter,
  type RawTokenResponse,
} from './types.js';
import { codeChallenge } from './pkce.js';

const AUTHORIZE = 'https://backboard.railway.com/oauth/auth';
const TOKEN = 'https://backboard.railway.com/oauth/token';
const USERINFO = 'https://backboard.railway.com/oauth/me';
const GRAPHQL = 'https://backboard.railway.com/graphql/v2';

/** Railway access tokens live one hour, so refreshing is the common path, not an edge case. */
export function createRailwayAdapter({ fetch }: AdapterDeps): ProviderAdapter {
  async function postToken(client: OAuthClient, form: URLSearchParams): Promise<RawTokenResponse> {
    const response = await fetch(TOKEN, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicAuth(client),
      },
      body: form,
    });
    return (await response.json()) as RawTokenResponse;
  }

  return {
    id: 'railway',
    scopes: ['openid', 'profile', 'email', 'offline_access', 'workspace:admin'],
    usesPkce: true,
    consentPreview: [
      'Create a Railway project, environment and service in the workspace you choose',
      'Point the service at the container image your repository builds',
      'Set the service variables the sandbox needs and bind your domain to it',
    ],

    authorizeUrl(client, params) {
      return buildAuthorizeUrl(AUTHORIZE, client, params, {
        scopes: this.scopes,
        pkce: true,
        challenge: codeChallenge(params.codeVerifier),
      });
    },

    async exchangeCode(client, { code, codeVerifier }) {
      return toTokenSet(
        'railway',
        await postToken(
          client,
          new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: client.redirectUri,
            code_verifier: codeVerifier,
          }),
        ),
      );
    },

    async refresh(client, refreshToken) {
      return toTokenSet(
        'railway',
        await postToken(
          client,
          new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
        ),
      );
    },

    async identify(accessToken) {
      const response = await fetch(USERINFO, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) {
        throw new ProviderHttpError('railway', response.status, await response.text());
      }
      // Without the `profile` scope Railway returns only the subject claim.
      const me = (await response.json()) as { sub: string; email?: string; name?: string };
      return { ref: me.sub, label: me.email ?? me.name ?? 'Railway account' };
    },

    async checkAccess(accessToken) {
      // Provisioning starts by listing the workspaces the user shared at consent, and that
      // list hangs off `me` - which an OAuth token may only read with the `profile` scope.
      const response = await fetch(GRAPHQL, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ me { id } }' }),
      });
      if (!response.ok) return { ok: false, missing: 'workspace access' };
      const body = (await response.json()) as { errors?: { message?: string }[] };
      if (!body.errors?.length) return { ok: true };
      const notAuthorized = body.errors.some((e) => /not authorized/i.test(e.message ?? ''));
      return {
        ok: false,
        missing: notAuthorized ? 'profile and workspace access' : 'workspace access',
      };
    },
  };
}
