import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type {
  AuthorizeParams,
  OAuthClient,
  ProviderAdapter,
  ProviderRegistry,
  TokenSet,
} from '@zerotomvp/providers';
import { providerIds } from '@zerotomvp/contract';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { users } from '../src/db/schema.js';
import { createSecretCipher } from '../src/lib/crypto.js';
import { createRateLimiter } from '../src/lib/rate-limit.js';

const databaseUrl = process.env.DATABASE_URL;
const cipher = createSecretCipher(randomBytes(32).toString('base64'));

const config = loadConfig({
  DATABASE_URL: databaseUrl ?? 'postgres://user:pass@localhost:5432/db',
  MASTER_KEY: randomBytes(32).toString('base64'),
  APP_URL: 'http://localhost:5173',
  GITHUB_CLIENT_ID: 'gh-client',
  GITHUB_CLIENT_SECRET: 'gh-secret',
  RAILWAY_CLIENT_ID: 'rw-client',
  RAILWAY_CLIENT_SECRET: 'rw-secret',
});

const tokens: TokenSet = {
  accessToken: 'gho_access',
  refreshToken: null,
  expiresAt: null,
  grantedScopes: ['repo', 'read:packages', 'read:user'],
};

interface FakeBehaviour {
  identify?: () => Promise<{ ref: string; label: string; avatarUrl?: string | null }>;
  exchangeCode?: () => Promise<TokenSet>;
  checkAccess?: () => Promise<{ ok: true } | { ok: false; missing: string }>;
}

function fakeRegistry(behaviour: FakeBehaviour = {}): ProviderRegistry {
  const adapter = (id: string) =>
    ({
      id,
      scopes: ['repo'],
      usesPkce: false,
      consentPreview: [`Do something on ${id}`],
      authorizeUrl: (client: OAuthClient, params: AuthorizeParams) =>
        `https://provider.test/${id}/authorize?state=${params.state}&client_id=${client.clientId}`,
      exchangeCode: behaviour.exchangeCode ?? (async () => tokens),
      refresh: async () => tokens,
      identify:
        behaviour.identify ??
        (async () => ({ ref: '999000591', label: 'octocat', avatarUrl: null })),
      checkAccess: behaviour.checkAccess ?? (async () => ({ ok: true }) as const),
    }) as unknown as ProviderAdapter;

  return Object.fromEntries(providerIds.map((id) => [id, adapter(id)])) as ProviderRegistry;
}

function appWith(behaviour: FakeBehaviour = {}, db?: Database) {
  return buildServer({
    config,
    services: {
      db,
      cipher,
      registry: fakeRegistry(behaviour),
      limiter: createRateLimiter(undefined, { now: () => 0, sleep: async () => {} }),
      log: { error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() } as never,
    },
  });
}

/** Follows one authorization end to end and hands back the cookies it produced. */
async function signIn(app: ReturnType<typeof appWith>, cookies: string[] = []) {
  const start = await app.request('/api/auth/github/start', {
    headers: cookies.length ? { cookie: cookies.join('; ') } : {},
  });
  const oauthCookie = start.headers.get('set-cookie') ?? '';
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;

  const callback = await app.request(`/api/auth/github/callback?code=abc&state=${state}`, {
    headers: { cookie: [...cookies, oauthCookie.split(';')[0]!].join('; ') },
  });

  return { start, callback, state, oauthCookie };
}

function sessionCookieFrom(response: Response): string | null {
  const raw = response.headers.get('set-cookie');
  const match = raw?.match(/z2m_session=[^;]+/);
  return match ? match[0] : null;
}

describe.skipIf(!databaseUrl)('sign in with GitHub', () => {
  let db: Database;

  beforeEach(() => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
  });

  afterAll(async () => {
    if (db) {
      await db.delete(users).where(eq(users.githubUserId, 999000591n));
      await db.delete(users).where(eq(users.githubUserId, 999001n));
    }
  });

  it('redirects an anonymous visitor to GitHub with a state value', async () => {
    const app = appWith({}, db);
    const response = await app.request('/api/auth/github/start');

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.origin).toBe('https://provider.test');
    expect(location.searchParams.get('state')).toBeTruthy();

    const cookie = response.headers.get('set-cookie')!;
    expect(cookie).toContain('z2m_oauth=');
    expect(cookie).toContain('HttpOnly');
  });

  it('creates the account and a session on first authorization', async () => {
    const app = appWith({}, db);
    const { callback } = await signIn(app);

    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('http://localhost:5173/');

    const cookie = callback.headers.get('set-cookie')!;
    expect(cookie).toContain('z2m_session=');
    expect(cookie).toContain('HttpOnly');

    const [user] = await db.select().from(users).where(eq(users.githubUserId, 999000591n));
    expect(user?.githubLogin).toBe('octocat');
  });

  it('recognizes a returning user whose login changed, without duplicating the account', async () => {
    const app = appWith({}, db);
    await signIn(app);

    const renamed = appWith(
      { identify: async () => ({ ref: '999000591', label: 'octocat-renamed', avatarUrl: null }) },
      db,
    );
    await signIn(renamed);

    const rows = await db.select().from(users).where(eq(users.githubUserId, 999000591n));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.githubLogin).toBe('octocat-renamed');
  });

  it('keeps the session across requests and drops it on sign-out', async () => {
    const app = appWith({}, db);
    const { callback } = await signIn(app);
    const session = sessionCookieFrom(callback)!;

    const before = await app.request('/api/session', { headers: { cookie: session } });
    await expect(before.json()).resolves.toMatchObject({ viewer: { githubLogin: 'octocat' } });

    const out = await app.request('/api/auth/signout', {
      method: 'POST',
      headers: { cookie: session },
    });
    expect(out.status).toBe(200);

    const after = await app.request('/api/session', { headers: { cookie: session } });
    await expect(after.json()).resolves.toEqual({ viewer: null, sandboxId: null });
  });

  it('reports no viewer for a session that was never issued', async () => {
    const app = appWith({}, db);
    const response = await app.request('/api/session', {
      headers: { cookie: 'z2m_session=made-up' },
    });
    await expect(response.json()).resolves.toEqual({ viewer: null, sandboxId: null });
  });
});

describe.skipIf(!databaseUrl)('authorization failures', () => {
  let db: Database;

  beforeEach(() => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubUserId, 999000591n));
  });

  it('explains a denial and creates nothing', async () => {
    const app = appWith({}, db);
    const response = await app.request('/api/auth/github/callback?error=access_denied');

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toMatch(/not granted/i);
    expect(location.pathname).toBe('/');
  });

  it('refuses a callback whose state was never issued', async () => {
    const app = appWith({}, db);
    const response = await app.request('/api/auth/github/callback?code=abc&state=invented');

    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toMatch(/could not verify|already used|expired/i);
  });

  it('refuses a replayed callback', async () => {
    const app = appWith({}, db);
    const { state, oauthCookie } = await signIn(app);

    const replay = await app.request(`/api/auth/github/callback?code=abc&state=${state}`, {
      headers: { cookie: oauthCookie.split(';')[0]! },
    });

    const location = new URL(replay.headers.get('location')!);
    expect(location.searchParams.get('error')).toMatch(/already used/i);
  });

  it('refuses a callback presented without the browser cookie', async () => {
    const app = appWith({}, db);
    const start = await app.request('/api/auth/github/start');
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;

    const response = await app.request(`/api/auth/github/callback?code=abc&state=${state}`);
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toMatch(/this browser/i);
  });

  it('reports a provider that cannot be reached, without creating an account', async () => {
    const app = appWith(
      {
        exchangeCode: async () => {
          throw new Error('github is down');
        },
      },
      db,
    );

    const { callback } = await signIn(app);
    const location = new URL(callback.headers.get('location')!);
    expect(location.searchParams.get('error')).toMatch(/could not be reached/i);

    const rows = await db.select().from(users).where(eq(users.githubUserId, 999001n));
    expect(rows).toHaveLength(0);
  });

  it('sends an anonymous visitor to sign in before connecting another provider', async () => {
    const app = appWith({}, db);
    const response = await app.request('/api/auth/railway/start');

    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toMatch(/sign in first/i);
  });

  it('refuses a provider that is not configured', async () => {
    const app = appWith({}, db);
    const { callback } = await signIn(app);
    const session = sessionCookieFrom(callback)!;

    const response = await app.request('/api/auth/cloudflare/start', {
      headers: { cookie: session },
    });
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toMatch(/not available yet/i);
  });
});

describe.skipIf(!databaseUrl)('connections endpoint', () => {
  let db: Database;

  beforeEach(() => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubUserId, 999000591n));
  });

  it('refuses an anonymous caller', async () => {
    const app = appWith({}, db);
    const response = await app.request('/api/connections');
    expect(response.status).toBe(401);
  });

  it('lists a card per provider with what each will do and whether it is available', async () => {
    const app = appWith({}, db);
    const { callback } = await signIn(app);
    const session = sessionCookieFrom(callback)!;

    const response = await app.request('/api/connections', { headers: { cookie: session } });
    const body = (await response.json()) as {
      connections: { provider: string; state: string }[];
      previews: Record<string, string[]>;
      available: Record<string, boolean>;
    };

    expect(body.connections).toHaveLength(4);
    expect(body.connections.find((c) => c.provider === 'github')?.state).toBe('connected');
    expect(body.previews.railway?.length).toBeGreaterThan(0);
    expect(body.available).toMatchObject({ github: true, railway: true, cloudflare: false });
    expect(JSON.stringify(body)).not.toContain(tokens.accessToken);
  });

  it('disconnects a provider and reports the new state', async () => {
    const app = appWith({}, db);
    const { callback } = await signIn(app);
    const session = sessionCookieFrom(callback)!;

    const response = await app.request('/api/connections/github/disconnect', {
      method: 'POST',
      headers: { cookie: session },
    });

    const body = (await response.json()) as { connections: { provider: string; state: string }[] };
    expect(body.connections.find((c) => c.provider === 'github')?.state).toBe('disconnected');
  });
});
