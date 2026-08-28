import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ProviderRegistry } from '@zerotomvp/providers';
import { createDatabase, type Database } from '../src/db/client.js';
import { providerConnections, sessions, users } from '../src/db/schema.js';
import { createSecretCipher } from '../src/lib/crypto.js';
import {
  AUTHORIZATION_TTL_MS,
  consumeAuthorization,
  purgeExpiredAuthorizations,
  startAuthorization,
} from '../src/oauth/authorization.js';
import {
  beginConnecting,
  completeConnection,
  disconnect,
  expireStaleConnecting,
  listConnections,
  markNeedsReconnect,
} from '../src/oauth/connections.js';

const databaseUrl = process.env.DATABASE_URL;
const cipher = createSecretCipher(randomBytes(32).toString('base64'));

/** Adapters are exercised in packages/providers; here they only need to be steerable. */
function fakeRegistry(overrides: Partial<Record<string, unknown>> = {}): ProviderRegistry {
  const base = {
    checkAccess: async () => ({ ok: true }) as const,
    accountMatches: undefined,
    ...overrides,
  };
  return new Proxy({} as ProviderRegistry, { get: () => base }) as ProviderRegistry;
}

const tokens = {
  accessToken: 'gho_access',
  refreshToken: 'refresh',
  expiresAt: new Date(Date.now() + 3_600_000),
  grantedScopes: ['repo'],
};

describe.skipIf(!databaseUrl)('oauth authorization state', () => {
  let db: Database;
  let userId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 1000)),
        githubLogin: 'oauth-test',
      })
      .returning();
    userId = user!.id;
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'oauth-test'));
  });

  it('round trips the PKCE verifier without storing it in the clear', async () => {
    const deps = { db, cipher };
    const started = await startAuthorization(deps, { provider: 'github', userId });

    const result = await consumeAuthorization(deps, {
      state: started.state,
      browserBinding: started.browserBinding,
      sessionId: null,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.codeVerifier).toBe(started.codeVerifier);
  });

  it('accepts a state value exactly once', async () => {
    const deps = { db, cipher };
    const started = await startAuthorization(deps, { provider: 'github', userId });
    const args = {
      state: started.state,
      browserBinding: started.browserBinding,
      sessionId: null,
    };

    await expect(consumeAuthorization(deps, args)).resolves.toMatchObject({ ok: true });
    await expect(consumeAuthorization(deps, args)).resolves.toEqual({
      ok: false,
      reason: 'state_reused',
    });
  });

  it('rejects an unknown state', async () => {
    await expect(
      consumeAuthorization(
        { db, cipher },
        { state: 'never-issued', browserBinding: 'x', sessionId: null },
      ),
    ).resolves.toEqual({ ok: false, reason: 'unknown_state' });
  });

  it('rejects an expired state', async () => {
    const past = new Date(Date.now() - AUTHORIZATION_TTL_MS - 1000);
    const deps = { db, cipher, now: () => past };
    const started = await startAuthorization(deps, { provider: 'railway', userId });

    await expect(
      consumeAuthorization(
        { db, cipher },
        { state: started.state, browserBinding: started.browserBinding, sessionId: null },
      ),
    ).resolves.toEqual({ ok: false, reason: 'state_expired' });
  });

  it('rejects a callback presented by a different browser', async () => {
    const deps = { db, cipher };
    const started = await startAuthorization(deps, { provider: 'github', userId });

    await expect(
      consumeAuthorization(deps, {
        state: started.state,
        browserBinding: 'someone-elses-cookie',
        sessionId: null,
      }),
    ).resolves.toEqual({ ok: false, reason: 'wrong_browser' });
  });

  it('rejects a callback presented by another session', async () => {
    const deps = { db, cipher };
    const [session] = await db
      .insert(sessions)
      .values({
        userId,
        tokenHash: `hash-${randomBytes(8).toString('hex')}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    const [otherSession] = await db
      .insert(sessions)
      .values({
        userId,
        tokenHash: `hash-${randomBytes(8).toString('hex')}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();

    const started = await startAuthorization(deps, {
      provider: 'supabase',
      userId,
      sessionId: session!.id,
    });

    await expect(
      consumeAuthorization(deps, {
        state: started.state,
        browserBinding: started.browserBinding,
        sessionId: otherSession!.id,
      }),
    ).resolves.toEqual({ ok: false, reason: 'wrong_session' });
  });

  it('accepts a sign-in callback, which has no session yet', async () => {
    const deps = { db, cipher };
    const started = await startAuthorization(deps, { provider: 'github', sessionId: null });

    await expect(
      consumeAuthorization(deps, {
        state: started.state,
        browserBinding: started.browserBinding,
        sessionId: null,
      }),
    ).resolves.toMatchObject({ ok: true, userId: null });
  });

  it('purges authorizations nobody came back for', async () => {
    const past = new Date(Date.now() - AUTHORIZATION_TTL_MS - 1000);
    await startAuthorization({ db, cipher, now: () => past }, { provider: 'cloudflare', userId });
    await expect(purgeExpiredAuthorizations({ db, cipher })).resolves.toBeGreaterThan(0);
  });
});

describe.skipIf(!databaseUrl)('connection lifecycle', () => {
  let db: Database;
  let userId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 1000)),
        githubLogin: 'conn-test',
      })
      .returning();
    userId = user!.id;
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'conn-test'));
  });

  it('starts every provider as not_connected', async () => {
    const views = await listConnections({ db, cipher, registry: fakeRegistry() }, userId);
    expect(views).toHaveLength(4);
    expect(views.every((view) => view.state === 'not_connected')).toBe(true);
  });

  it('moves connecting -> connected and hides the credentials', async () => {
    const deps = { db, cipher, registry: fakeRegistry() };
    await beginConnecting(deps, { userId, provider: 'github' });

    const connecting = await listConnections(deps, userId);
    expect(connecting.find((v) => v.provider === 'github')?.state).toBe('connecting');

    const result = await completeConnection(deps, {
      userId,
      provider: 'github',
      tokens,
      account: { ref: '42', label: 'octocat' },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.view.state).toBe('connected');
      expect(result.view.accountLabel).toBe('octocat');
      expect(JSON.stringify(result.view)).not.toContain(tokens.accessToken);
    }

    const [row] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.userId, userId));
    expect(row!.accessTokenCt).not.toBeNull();
    expect(row!.accessTokenCt!.toString('utf8')).not.toContain(tokens.accessToken);
  });

  it('refuses a grant that is missing a permission and says which', async () => {
    const deps = {
      db,
      cipher,
      registry: fakeRegistry({
        checkAccess: async () => ({ ok: false, missing: 'projects:read' }),
      }),
    };

    const result = await completeConnection(deps, {
      userId,
      provider: 'supabase',
      tokens,
      account: { ref: 'org-a', label: 'Org A' },
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'insufficient_scope',
      missing: 'projects:read',
    });
    const views = await listConnections(deps, userId);
    const supabase = views.find((v) => v.provider === 'supabase');
    expect(supabase?.state).toBe('needs_reconnect');
    expect(supabase?.message).toContain('projects:read');
  });

  it('refuses a reconnect from a different provider account', async () => {
    const deps = { db, cipher, registry: fakeRegistry() };
    await completeConnection(deps, {
      userId,
      provider: 'railway',
      tokens,
      account: { ref: 'user-1', label: 'first@example.com' },
    });

    const result = await completeConnection(deps, {
      userId,
      provider: 'railway',
      tokens,
      account: { ref: 'user-2', label: 'second@example.com' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'account_mismatch' });
    if (!result.ok && result.reason === 'account_mismatch') {
      expect(result.message).toContain('first@example.com');
    }
  });

  it('accepts a reconnect when the provider says the account still matches', async () => {
    const deps = {
      db,
      cipher,
      registry: fakeRegistry({
        accountMatches: (previous: string, current: string) =>
          current.split(',').some((org) => previous.split(',').includes(org)),
      }),
    };
    await completeConnection(deps, {
      userId,
      provider: 'supabase',
      tokens,
      account: { ref: 'org-a', label: 'Org A' },
    });

    const result = await completeConnection(deps, {
      userId,
      provider: 'supabase',
      tokens,
      account: { ref: 'org-a,org-b', label: 'Org A, Org B' },
    });

    expect(result.ok).toBe(true);
  });

  it('pauses on a failed refresh', async () => {
    const deps = { db, cipher, registry: fakeRegistry() };
    await completeConnection(deps, {
      userId,
      provider: 'cloudflare',
      tokens,
      account: { ref: 'cf-1', label: 'a.com' },
    });

    await markNeedsReconnect(deps, {
      userId,
      provider: 'cloudflare',
      message: 'Cloudflare rejected the refresh token',
    });

    const views = await listConnections(deps, userId);
    expect(views.find((v) => v.provider === 'cloudflare')?.state).toBe('needs_reconnect');
  });

  it('disconnect destroys credentials but keeps the account visible', async () => {
    const deps = { db, cipher, registry: fakeRegistry() };
    await completeConnection(deps, {
      userId,
      provider: 'github',
      tokens,
      account: { ref: '42', label: 'octocat' },
    });

    await disconnect(deps, { userId, provider: 'github' });

    const [row] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.userId, userId));
    expect(row!.state).toBe('disconnected');
    expect(row!.accessTokenCt).toBeNull();
    expect(row!.refreshTokenCt).toBeNull();
    expect(row!.dataKeyCt).toBeNull();
    expect(row!.accountLabel).toBe('octocat');
  });

  it('returns an abandoned authorization to not_connected', async () => {
    const deps = { db, cipher, registry: fakeRegistry() };
    await beginConnecting(
      { ...deps, now: () => new Date(Date.now() - AUTHORIZATION_TTL_MS - 60_000) },
      { userId, provider: 'railway' },
    );

    await expect(expireStaleConnecting(deps)).resolves.toBeGreaterThan(0);
    const views = await listConnections(deps, userId);
    expect(views.find((v) => v.provider === 'railway')?.state).toBe('not_connected');
  });
});
