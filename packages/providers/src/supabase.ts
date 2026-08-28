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

const AUTHORIZE = 'https://api.supabase.com/v1/oauth/authorize';
const TOKEN = 'https://api.supabase.com/v1/oauth/token';
const API = 'https://api.supabase.com/v1';

interface Organization {
  id: string;
  name: string;
}

/**
 * Supabase fixes the scope set on the OAuth app itself: the authorize request carries no scope
 * and the token response reports none, so a missing permission is invisible until an endpoint
 * refuses. `checkAccess` therefore calls the endpoints provisioning depends on.
 * There is also no identity endpoint for OAuth tokens (`/v1/profile` answers "does not support
 * oauth access yet"), so the account is identified by the organizations it can reach.
 */
export function createSupabaseAdapter({ fetch }: AdapterDeps): ProviderAdapter {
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

  async function organizations(accessToken: string): Promise<Organization[]> {
    const response = await fetch(`${API}/organizations`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new ProviderHttpError('supabase', response.status, await response.text());
    }
    return (await response.json()) as Organization[];
  }

  return {
    id: 'supabase',
    scopes: [],
    usesPkce: true,
    consentPreview: [
      'Create a Supabase project in the organization you choose',
      'Create one storage bucket in that project',
      'Read the project keys so your deployed app can reach the bucket',
    ],

    authorizeUrl(client, params) {
      return buildAuthorizeUrl(AUTHORIZE, client, params, {
        scopes: [],
        pkce: true,
        challenge: codeChallenge(params.codeVerifier),
      });
    },

    async exchangeCode(client, { code, codeVerifier }) {
      return toTokenSet(
        'supabase',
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
        'supabase',
        await postToken(
          client,
          new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
        ),
      );
    },

    async identify(accessToken) {
      const orgs = await organizations(accessToken);
      const refs = orgs.map((org) => org.id).sort();
      return {
        // The organization set is the only stable identity an OAuth token exposes.
        ref: refs.join(','),
        label: orgs.map((org) => org.name).join(', ') || 'Supabase account',
      };
    },

    accountMatches(previousRef, currentRef) {
      // Identity is the organization set: a user joining another organization is still the same
      // account, but authorizing an unrelated one must not adopt the existing resources.
      const previous = new Set(previousRef.split(',').filter(Boolean));
      const current = currentRef.split(',').filter(Boolean);
      return current.some((org) => previous.has(org));
    },

    async checkAccess(accessToken) {
      const orgs = await fetch(`${API}/organizations`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (!orgs.ok) return { ok: false, missing: 'organizations:read' };

      // Projects is the scope users most often forget, and it only shows up on a real call.
      const projects = await fetch(`${API}/projects`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (!projects.ok) return { ok: false, missing: 'projects:read' };

      return { ok: true };
    },
  };
}
