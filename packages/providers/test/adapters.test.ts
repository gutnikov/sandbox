import { describe, expect, it, vi } from 'vitest';
import { providerIds } from '@zerotomvp/contract';
import { codeChallenge, createCodeVerifier, createProviderRegistry } from '../src/index.js';

const client = {
  clientId: 'client-abc',
  clientSecret: 'secret-xyz',
  redirectUri: 'http://localhost:5173/api/auth/x/callback',
};

function registryWith(handler: (url: string, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  return { registry: createProviderRegistry({ fetch: fetchMock as never }), fetchMock };
}

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('provider registry', () => {
  it('has an adapter for every provider in the contract', () => {
    const { registry } = registryWith(() => json({}));
    for (const id of providerIds) {
      expect(registry[id].id).toBe(id);
    }
  });

  it('tells the user what will be created before redirecting', () => {
    const { registry } = registryWith(() => json({}));
    for (const id of providerIds) {
      expect(registry[id].consentPreview.length).toBeGreaterThan(0);
    }
  });
});

describe('authorize urls', () => {
  const verifier = createCodeVerifier();

  it('carries state, redirect and client on every provider', () => {
    const { registry } = registryWith(() => json({}));
    for (const id of providerIds) {
      const url = new URL(
        registry[id].authorizeUrl(client, { state: 'st-123', codeVerifier: verifier }),
      );
      expect(url.searchParams.get('client_id')).toBe(client.clientId);
      expect(url.searchParams.get('redirect_uri')).toBe(client.redirectUri);
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('state')).toBe('st-123');
      expect(url.searchParams.get('client_secret')).toBeNull();
    }
  });

  it('sends a PKCE challenge exactly where the provider supports it', () => {
    const { registry } = registryWith(() => json({}));
    for (const id of providerIds) {
      const adapter = registry[id];
      const url = new URL(
        adapter.authorizeUrl(client, { state: 'st-123', codeVerifier: verifier }),
      );
      if (adapter.usesPkce) {
        expect(url.searchParams.get('code_challenge')).toBe(codeChallenge(verifier));
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      } else {
        expect(url.searchParams.get('code_challenge')).toBeNull();
      }
    }
  });

  it('asks Cloudflare only for scopes its client is registered with', () => {
    const { registry } = registryWith(() => json({}));
    const url = new URL(
      registry.cloudflare.authorizeUrl(client, { state: 'st-123', codeVerifier: verifier }),
    );
    expect(url.searchParams.get('scope')).toBe('zone.read dns.read dns.write offline_access');
    expect(url.searchParams.get('scope')).not.toContain('openid');
  });

  it('sends no scope for Supabase, which fixes them on the app', () => {
    const { registry } = registryWith(() => json({}));
    const url = new URL(
      registry.supabase.authorizeUrl(client, { state: 'st-123', codeVerifier: verifier }),
    );
    expect(url.searchParams.get('scope')).toBeNull();
  });
});

describe('token exchange', () => {
  it('normalizes GitHub comma-separated scopes and its missing expiry', async () => {
    const { registry } = registryWith(() =>
      json({ access_token: 'gho_x', scope: 'repo,read:user' }),
    );
    const tokens = await registry.github.exchangeCode(client, { code: 'c', codeVerifier: 'v' });
    expect(tokens).toEqual({
      accessToken: 'gho_x',
      refreshToken: null,
      expiresAt: null,
      grantedScopes: ['repo', 'read:user'],
    });
  });

  it('turns expires_in into an absolute expiry', async () => {
    const { registry } = registryWith(() =>
      json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'openid' }),
    );
    const before = Date.now();
    const tokens = await registry.railway.exchangeCode(client, { code: 'c', codeVerifier: 'v' });
    expect(tokens.refreshToken).toBe('r');
    expect(tokens.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 3_599_000);
  });

  it('authenticates at the token endpoint without leaking the secret into a URL', async () => {
    const { registry, fetchMock } = registryWith(() => json({ access_token: 'a' }));
    await registry.cloudflare.exchangeCode(client, { code: 'c', codeVerifier: 'v' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).not.toContain(client.clientSecret);
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`,
    );
  });

  it('reports a refused exchange as a provider error', async () => {
    const { registry } = registryWith(() =>
      json({ error: 'invalid_grant', error_description: 'code already used' }),
    );
    await expect(
      registry.supabase.exchangeCode(client, { code: 'c', codeVerifier: 'v' }),
    ).rejects.toThrow(/supabase responded/);
  });

  it('renews a GitHub token and keeps the rotated refresh token', async () => {
    const { registry, fetchMock } = registryWith(() =>
      json({
        access_token: 'gho_new',
        refresh_token: 'ghr_rotated',
        expires_in: 28800,
        scope: 'repo,read:user',
      }),
    );

    const tokens = await registry.github.refresh(client, 'ghr_old');

    expect(tokens.accessToken).toBe('gho_new');
    // GitHub rotates the refresh token on every renewal; dropping it loses the connection.
    expect(tokens.refreshToken).toBe('ghr_rotated');
    expect(tokens.expiresAt).not.toBeNull();

    const [, init] = fetchMock.mock.calls[0]!;
    const body = String((init as RequestInit).body);
    expect(body).toContain('grant_type=refresh_token');
    expect(body).toContain('refresh_token=ghr_old');
  });

  it('accepts a GitHub app that issues no expiry at all', async () => {
    const { registry } = registryWith(() => json({ access_token: 'gho_x', scope: 'repo' }));
    const tokens = await registry.github.exchangeCode(client, { code: 'c', codeVerifier: 'v' });
    expect(tokens.expiresAt).toBeNull();
    expect(tokens.refreshToken).toBeNull();
  });
});

describe('access checks', () => {
  it('fails GitHub when a required scope is absent from the response header', async () => {
    const { registry } = registryWith(
      () => new Response('{}', { status: 200, headers: { 'x-oauth-scopes': 'read:user' } }),
    );
    await expect(registry.github.checkAccess('t')).resolves.toEqual({
      ok: false,
      missing: 'repo',
    });
  });

  it('catches the Supabase scope that only surfaces on a real call', async () => {
    const { registry } = registryWith((url) =>
      url.includes('/projects')
        ? json({ message: 'OAuth token missing required scopes (projects_read)' }, { status: 403 })
        : json([{ id: 'org', name: 'Org' }]),
    );
    await expect(registry.supabase.checkAccess('t')).resolves.toEqual({
      ok: false,
      missing: 'projects:read',
    });
  });

  it('identifies a Supabase account by its organization set', async () => {
    const { registry } = registryWith(() =>
      json([
        { id: 'b-org', name: 'Beta' },
        { id: 'a-org', name: 'Alpha' },
      ]),
    );
    await expect(registry.supabase.identify('t')).resolves.toEqual({
      ref: 'a-org,b-org',
      label: 'Beta, Alpha',
    });
  });

  it('labels a Cloudflare connection with its zones', async () => {
    const { registry } = registryWith((url) =>
      url.includes('userinfo')
        ? json({ sub: 'cf-user-1' })
        : json({
            success: true,
            result: [
              { id: '1', name: 'a.com' },
              { id: '2', name: 'b.com' },
            ],
          }),
    );
    await expect(registry.cloudflare.identify('t')).resolves.toEqual({
      ref: 'cf-user-1',
      label: 'a.com, b.com',
    });
  });
});
