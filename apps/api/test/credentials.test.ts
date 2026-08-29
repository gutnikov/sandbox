import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { ProviderHttpError, type ProviderRegistry, type TokenSet } from '@zerotomvp/providers';
import { createDatabase, type Database } from '../src/db/client.js';
import { providerConnections, users } from '../src/db/schema.js';
import { createSecretCipher } from '../src/lib/crypto.js';
import { createRateLimiter } from '../src/lib/rate-limit.js';
import { completeConnection, listConnections } from '../src/oauth/connections.js';
import { callProvider, ConnectionUnavailableError } from '../src/oauth/credentials.js';

const databaseUrl = process.env.DATABASE_URL;
const cipher = createSecretCipher(randomBytes(32).toString('base64'));
const limiter = createRateLimiter(undefined, { now: () => 0, sleep: async () => {} });
const clients = () => ({ clientId: 'id', clientSecret: 'secret', redirectUri: 'http://x/cb' });

function registryWith(refresh: () => Promise<TokenSet>): ProviderRegistry {
  const adapter = { checkAccess: async () => ({ ok: true }) as const, refresh };
  return new Proxy({} as ProviderRegistry, { get: () => adapter }) as ProviderRegistry;
}

const freshTokens = (accessToken: string, expiresInMs: number | null): TokenSet => ({
  accessToken,
  refreshToken: 'refresh-1',
  expiresAt: expiresInMs === null ? null : new Date(Date.now() + expiresInMs),
  grantedScopes: ['workspace:admin'],
});

describe.skipIf(!databaseUrl)('callProvider', () => {
  let db: Database;
  let userId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 10000)),
        githubLogin: 'cred-test',
      })
      .returning();
    userId = user!.id;
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'cred-test'));
  });

  async function connect(deps: { registry: ProviderRegistry }, tokens: TokenSet) {
    await completeConnection(
      { db, cipher, registry: deps.registry },
      { userId, provider: 'railway', tokens, account: { ref: 'acct', label: 'acct@example.com' } },
    );
  }

  it('passes a live token straight through', async () => {
    const refresh = vi.fn();
    const registry = registryWith(refresh as never);
    await connect({ registry }, freshTokens('access-1', 3_600_000));

    const seen = await callProvider(
      { db, cipher, registry, limiter, clients },
      { userId, provider: 'railway' },
      async (token) => token,
    );

    expect(seen).toBe('access-1');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes before an expiry it can see coming', async () => {
    const refresh = vi.fn(async () => freshTokens('access-2', 3_600_000));
    const registry = registryWith(refresh);
    await connect({ registry }, freshTokens('access-1', 10_000));

    const seen = await callProvider(
      { db, cipher, registry, limiter, clients },
      { userId, provider: 'railway' },
      async (token) => token,
    );

    expect(refresh).toHaveBeenCalledOnce();
    expect(seen).toBe('access-2');
  });

  it('refreshes once and replays when the provider says 401 anyway', async () => {
    const refresh = vi.fn(async () => freshTokens('access-2', 3_600_000));
    const registry = registryWith(refresh);
    await connect({ registry }, freshTokens('access-1', 3_600_000));

    const run = vi.fn(async (token: string) => {
      if (token === 'access-1') throw new ProviderHttpError('railway', 401, 'expired');
      return token;
    });

    const seen = await callProvider(
      { db, cipher, registry, limiter, clients },
      { userId, provider: 'railway' },
      run,
    );

    expect(run).toHaveBeenCalledTimes(2);
    expect(seen).toBe('access-2');
  });

  it('persists the refreshed token so the next call does not refresh again', async () => {
    const refresh = vi.fn(async () => freshTokens('access-2', 3_600_000));
    const registry = registryWith(refresh);
    await connect({ registry }, freshTokens('access-1', 10_000));
    const deps = { db, cipher, registry, limiter, clients };

    await callProvider(deps, { userId, provider: 'railway' }, async (t) => t);
    const second = await callProvider(deps, { userId, provider: 'railway' }, async (t) => t);

    expect(refresh).toHaveBeenCalledOnce();
    expect(second).toBe('access-2');
  });

  it('pauses the connection when the refresh itself is refused', async () => {
    const refresh = vi.fn(async () => {
      throw new ProviderHttpError('railway', 400, 'invalid_grant');
    });
    const registry = registryWith(refresh);
    await connect({ registry }, freshTokens('access-1', 10_000));
    const deps = { db, cipher, registry, limiter, clients };

    await expect(
      callProvider(deps, { userId, provider: 'railway' }, async (t) => t),
    ).rejects.toBeInstanceOf(ConnectionUnavailableError);

    const views = await listConnections(deps, userId);
    const railway = views.find((view) => view.provider === 'railway');
    expect(railway?.state).toBe('needs_reconnect');
    expect(railway?.message).toMatch(/revoked/i);
  });

  it('does not retry forever once a connection needs reconnecting', async () => {
    const refresh = vi.fn(async () => {
      throw new ProviderHttpError('railway', 400, 'invalid_grant');
    });
    const registry = registryWith(refresh);
    await connect({ registry }, freshTokens('access-1', 10_000));
    const deps = { db, cipher, registry, limiter, clients };

    await expect(
      callProvider(deps, { userId, provider: 'railway' }, async (t) => t),
    ).rejects.toThrow();
    await expect(
      callProvider(deps, { userId, provider: 'railway' }, async (t) => t),
    ).rejects.toThrow(/reconnect/i);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('asks for a reconnect when the provider issues no refresh token', async () => {
    const registry = registryWith(async () => {
      throw new Error('should not be called');
    });
    await connect({ registry }, { ...freshTokens('access-1', 10_000), refreshToken: null });

    await expect(
      callProvider(
        { db, cipher, registry, limiter, clients },
        { userId, provider: 'railway' },
        async (t) => t,
      ),
    ).rejects.toThrow(/issues no refresh token/);
  });

  it('refuses to call a provider that was never connected', async () => {
    const registry = registryWith(async () => freshTokens('x', 1000));
    await expect(
      callProvider(
        { db, cipher, registry, limiter, clients },
        { userId, provider: 'github' },
        async (t) => t,
      ),
    ).rejects.toThrow(/not connected/);
  });

  it('never writes a token to the database in the clear', async () => {
    const registry = registryWith(async () => freshTokens('access-2', 3_600_000));
    await connect({ registry }, freshTokens('super-secret-access', 3_600_000));

    const [row] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.userId, userId));

    expect(row!.accessTokenCt!.toString('utf8')).not.toContain('super-secret-access');
  });
});

describe.skipIf(!databaseUrl)('credentials that can no longer be read', () => {
  let db: Database;
  let userId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 10000)),
        githubLogin: 'lostkey-test',
      })
      .returning();
    userId = user!.id;
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'lostkey-test'));
  });

  it('asks for a reconnect when the master key no longer opens the credential', async () => {
    const registry = registryWith(async () => freshTokens('x', 1000));
    // Stored under one key...
    await completeConnection(
      { db, cipher, registry },
      {
        userId,
        provider: 'railway',
        tokens: freshTokens('access-1', 3_600_000),
        account: { ref: 'acct', label: 'acct@example.com' },
      },
    );

    // ...read with another, as happens after a key rotation or a restored environment.
    const otherKey = createSecretCipher(randomBytes(32).toString('base64'));
    const deps = { db, cipher: otherKey, registry, limiter, clients };

    await expect(
      callProvider(deps, { userId, provider: 'railway' }, async (t) => t),
    ).rejects.toThrow(/can no longer read its stored access/i);

    const views = await listConnections(deps, userId);
    expect(views.find((view) => view.provider === 'railway')?.state).toBe('needs_reconnect');
  });
});
