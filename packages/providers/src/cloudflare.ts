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

const AUTHORIZE = 'https://dash.cloudflare.com/oauth2/auth';
const TOKEN = 'https://dash.cloudflare.com/oauth2/token';
const USERINFO = 'https://dash.cloudflare.com/oauth2/userinfo';
const API = 'https://api.cloudflare.com/client/v4';

interface Zone {
  id: string;
  name: string;
}

/**
 * Cloudflare names scopes after the dashboard checkboxes: "Read" is `.read`, "Edit" is `.write`,
 * and a client may request nothing it was not registered with - `openid` included. The zone list
 * doubles as the connection's label, since the account scopes we hold do not include account read.
 */
export function createCloudflareAdapter({ fetch }: AdapterDeps): ProviderAdapter {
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

  async function zones(accessToken: string): Promise<Zone[]> {
    const response = await fetch(`${API}/zones?per_page=50`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new ProviderHttpError('cloudflare', response.status, await response.text());
    }
    const body = (await response.json()) as { success: boolean; result?: Zone[] };
    return body.result ?? [];
  }

  return {
    id: 'cloudflare',
    scopes: ['zone.read', 'dns.read', 'dns.write', 'offline_access'],
    usesPkce: true,
    consentPreview: [
      'List the zones on your account so you can pick a domain',
      'Create one DNS record pointing the hostname you choose at your hosting',
      'Leave every other record untouched',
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
        'cloudflare',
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
        'cloudflare',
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
        throw new ProviderHttpError('cloudflare', response.status, await response.text());
      }
      const claims = (await response.json()) as { sub: string };
      const names = (await zones(accessToken)).map((zone) => zone.name);
      const label =
        names.length === 0
          ? 'no zones'
          : names.length <= 2
            ? names.join(', ')
            : `${names.slice(0, 2).join(', ')} +${names.length - 2} more`;
      return { ref: claims.sub, label };
    },

    async checkAccess(accessToken) {
      const response = await fetch(`${API}/zones?per_page=1`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      return response.ok ? { ok: true } : { ok: false, missing: 'zone.read' };
    },
  };
}
