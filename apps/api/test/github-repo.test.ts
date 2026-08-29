import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ProviderRegistry, TokenSet } from '@zerotomvp/providers';
import { createDatabase, type Database } from '../src/db/client.js';
import { sandboxes, sandboxResources, users } from '../src/db/schema.js';
import { createSecretCipher } from '../src/lib/crypto.js';
import { createRateLimiter } from '../src/lib/rate-limit.js';
import { completeConnection } from '../src/oauth/connections.js';
import { createGithubRepoStep, SANDBOX_MARKER } from '../src/provisioning/github-repo.js';
import { RateLimitedError, UserActionRequiredError } from '../src/provisioning/errors.js';

const databaseUrl = process.env.DATABASE_URL;
const cipher = createSecretCipher(randomBytes(32).toString('base64'));
const limiter = createRateLimiter(undefined, { now: () => 0, sleep: async () => {} });
const clients = () => ({ clientId: 'id', clientSecret: 'secret', redirectUri: 'http://x/cb' });

const registry = new Proxy({} as ProviderRegistry, {
  get: () => ({ checkAccess: async () => ({ ok: true }) as const, refresh: async () => tokens }),
}) as ProviderRegistry;

const tokens: TokenSet = {
  accessToken: 'gho_access',
  refreshToken: 'ghr_refresh',
  expiresAt: new Date(Date.now() + 3_600_000),
  grantedScopes: ['repo'],
};

function repo(name: string, description = `${SANDBOX_MARKER}.`) {
  return {
    id: 1,
    name,
    full_name: `octocat/${name}`,
    html_url: `https://github.com/octocat/${name}`,
    private: true,
    default_branch: 'main',
    description,
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe.skipIf(!databaseUrl)('github repository provisioning', () => {
  let db: Database;
  let userId: string;
  let sandboxId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 2 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 100000)),
        githubLogin: 'repo-test',
      })
      .returning();
    userId = user!.id;
    const [sandbox] = await db
      .insert(sandboxes)
      .values({ userId, name: 'sandbox', slug: `repo-${randomBytes(4).toString('hex')}` })
      .returning();
    sandboxId = sandbox!.id;

    await completeConnection(
      { db, cipher, registry },
      { userId, provider: 'github', tokens, account: { ref: '1', label: 'octocat' } },
    );
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'repo-test'));
  });

  function stepWith(
    handler: (url: string, init?: RequestInit) => Response,
    webhookReachable = false,
  ) {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // Enabling Actions happens on every run; tests that care assert on the call itself.
      if (url.includes('/actions/permissions')) return new Response(null, { status: 204 });
      return handler(url, init);
    });
    const step = createGithubRepoStep({
      db,
      cipher,
      registry,
      limiter,
      clients,
      templateRepo: 'gutnikov/sandbox-template',
      deployWebhookUrl: 'https://zerotomvp.xyz/api/hooks/deploy',
      webhookReachable,
      fetchImpl: fetchImpl as never,
    });
    return { step, fetchImpl };
  }

  const context = () => ({ sandboxId, userId, slug: 'octocat-sandbox', attempt: 1 });

  it('generates a private repository from the template', async () => {
    const { step, fetchImpl } = stepWith((url) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.includes('/repos/octocat/sandbox')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) return json(repo('sandbox'), 201);
      return json({}, 500);
    });

    const outcome = await step(context());

    expect(outcome.resourceRef).toBe('octocat/sandbox');
    const generate = fetchImpl.mock.calls.find(([url]) => String(url).includes('/generate'))!;
    const body = JSON.parse(String((generate[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).toMatchObject({ owner: 'octocat', name: 'sandbox', private: true });
    expect(String(body.description)).toContain(SANDBOX_MARKER);
    expect(String(generate[0])).toContain('/repos/gutnikov/sandbox-template/generate');
  });

  it('records the repository so a second run does not create another', async () => {
    const { step } = stepWith((url) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.includes('/repos/octocat/sandbox')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) return json(repo('sandbox'), 201);
      return json({}, 500);
    });
    await step(context());

    const { step: again, fetchImpl } = stepWith((url) =>
      url.endsWith('/user') ? json({ login: 'octocat' }) : json({}, 500),
    );
    const outcome = await again(context());

    expect(outcome.resourceRef).toBe('octocat/sandbox');
    // Configuration is re-applied, but nothing is generated a second time.
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/generate'))).toBe(false);
  });

  it('takes the next name when the first is taken by an unrelated repository', async () => {
    const { step, fetchImpl } = stepWith((url) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      // `sandbox` exists but is not ours, so it must not be touched.
      if (url.endsWith('/repos/octocat/sandbox')) return json(repo('sandbox', 'my own project'));
      if (url.endsWith('/repos/octocat/sandbox-2')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) return json(repo('sandbox-2'), 201);
      return json({}, 500);
    });

    const outcome = await step(context());

    expect(outcome.resourceRef).toBe('octocat/sandbox-2');
    // The unrelated repository was read, never written to.
    const wrote = fetchImpl.mock.calls.some(
      ([url, init]) =>
        String(url).endsWith('/repos/octocat/sandbox') &&
        ((init as RequestInit | undefined)?.method ?? 'GET') !== 'GET',
    );
    expect(wrote).toBe(false);
  });

  it('walks past a name GitHub refuses as taken', async () => {
    const attempted: string[] = [];
    const { step } = stepWith((url, init) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.includes('/repos/octocat/sandbox')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) {
        const name = String(
          (JSON.parse(String((init as RequestInit).body)) as { name: string }).name,
        );
        attempted.push(name);
        return name === 'sandbox'
          ? json({ message: 'name already exists on this account' }, 422)
          : json(repo(name), 201);
      }
      return json({}, 500);
    });

    const outcome = await step(context());
    expect(attempted).toEqual(['sandbox', 'sandbox-2']);
    expect(outcome.resourceRef).toBe('octocat/sandbox-2');
  });

  it('adopts a repository left behind by a lost response', async () => {
    const { step, fetchImpl } = stepWith((url) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.endsWith('/repos/octocat/sandbox')) return json(repo('sandbox'));
      return json({}, 500);
    });

    const outcome = await step(context());

    expect(outcome.resourceRef).toBe('octocat/sandbox');
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/generate'))).toBe(false);

    const [recorded] = await db
      .select()
      .from(sandboxResources)
      .where(eq(sandboxResources.sandboxId, sandboxId));
    expect(recorded!.externalId).toBe('octocat/sandbox');
  });

  it('enables Actions on the repository it provisioned', async () => {
    const { step, fetchImpl } = stepWith((url) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.includes('/repos/octocat/sandbox')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) return json(repo('sandbox'), 201);
      return json({}, 500);
    });

    await step(context());

    const call = fetchImpl.mock.calls.find(([url]) => String(url).includes('/actions/permissions'));
    expect(call).toBeDefined();
    expect((call![1] as RequestInit).method).toBe('PUT');
  });

  it('issues no deploy secret while the platform is unreachable from a runner', async () => {
    const { step, fetchImpl } = stepWith((url) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.includes('/repos/octocat/sandbox')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) return json(repo('sandbox'), 201);
      return json({}, 500);
    });

    await step(context());

    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/actions/secrets'))).toBe(
      false,
    );
    const [row] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId));
    expect(row!.deploySecretHash).toBeNull();
  });

  it('seals the deploy secret and points the workflow at the platform', async () => {
    const written: Record<string, unknown> = {};
    const { step } = stepWith((url, init) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.includes('/repos/octocat/sandbox') && !url.includes('/actions'))
        return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) return json(repo('sandbox'), 201);
      if (url.endsWith('/actions/secrets/public-key')) {
        // A throwaway curve25519 public key, base64 as GitHub returns it.
        return json({ key_id: '1', key: 'eXHDbCJ6E6lzHV0nRRXvKMSFq6BFOBTiVIB4iSKmMEE=' });
      }
      if (url.includes('/actions/secrets/')) {
        written.secret = JSON.parse(String((init as RequestInit).body));
        return new Response(null, { status: 201 });
      }
      if (url.endsWith('/actions/variables')) {
        written.variable = JSON.parse(String((init as RequestInit).body));
        return new Response(null, { status: 201 });
      }
      return json({}, 500);
    }, true);

    await step(context());

    const secret = written.secret as { encrypted_value: string; key_id: string };
    expect(secret.key_id).toBe('1');
    expect(secret.encrypted_value.length).toBeGreaterThan(40);
    expect(written.variable).toEqual({
      name: 'ZEROTOMVP_DEPLOY_URL',
      value: 'https://zerotomvp.xyz/api/hooks/deploy',
    });

    const [row] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId));
    // Only the hash is kept: the secret itself exists once, on its way to GitHub.
    expect(row!.deploySecretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(secret)).not.toContain(row!.deploySecretHash);
  });

  it('turns a rate limit into a scheduled retry', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    const { step } = stepWith(() =>
      json({ message: 'API rate limit exceeded' }, 403, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(reset),
      }),
    );

    await expect(step(context())).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('asks the user to reconnect when the grant is too narrow', async () => {
    const { step } = stepWith(() =>
      json({ message: 'Resource not accessible by integration' }, 403),
    );

    await expect(step(context())).rejects.toBeInstanceOf(UserActionRequiredError);
    await expect(step(context())).rejects.toThrow(/repository access was not granted/i);
  });

  it('does not blame the user when the template itself is unreachable', async () => {
    const { step } = stepWith((url) => {
      if (url.endsWith('/user')) return json({ login: 'octocat' });
      if (url.includes('/repos/octocat/sandbox')) return json({ message: 'Not Found' }, 404);
      if (url.includes('/generate')) return json({ message: 'Not Found' }, 404);
      return json({}, 500);
    });

    await expect(step(context())).rejects.toThrow(/github responded 404/i);
  });
});
