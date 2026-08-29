import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { ProviderHttpError } from '@zerotomvp/providers';
import { createDatabase, type Database } from '../src/db/client.js';
import { provisioningSteps, sandboxes, sandboxResources, users } from '../src/db/schema.js';
import { ConnectionUnavailableError } from '../src/oauth/credentials.js';
import {
  backoffMs,
  classifyFailure,
  RateLimitedError,
  UserActionRequiredError,
} from '../src/provisioning/errors.js';
import {
  findResource,
  forgetResource,
  reconcileOrCreate,
} from '../src/provisioning/idempotency.js';
import { createRunner } from '../src/provisioning/runner.js';
import {
  claimNextStep,
  ensureSteps,
  failStep,
  listSteps,
  reclaimStuckSteps,
  requeueDueSteps,
  retryStep,
  succeedStep,
} from '../src/provisioning/steps.js';

const databaseUrl = process.env.DATABASE_URL;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

describe('failure classification', () => {
  it('blames the user account when a connection needs reconnecting, and pauses', () => {
    const failure = classifyFailure(
      new ConnectionUnavailableError('railway', 'needs_reconnect', 'Railway refused to renew'),
      'ref-1',
    );
    expect(failure).toMatchObject({
      blame: 'user_provider_account',
      paused: true,
      retryable: true,
    });
    expect(failure.remedy).toMatch(/reconnect railway/i);
  });

  it('schedules a rate-limited step for when the provider said to come back', () => {
    const at = new Date('2026-08-28T20:00:00Z');
    const failure = classifyFailure(new RateLimitedError(at), 'ref-1');
    expect(failure).toMatchObject({ blame: 'provider_outage', paused: false });
    expect(failure.retryAfter).toBe(at.toISOString());
  });

  it('passes a quota problem through with the remedy the user needs', () => {
    const failure = classifyFailure(
      new UserActionRequiredError(
        'This organization has no free project slots left.',
        'Choose another organization or upgrade on Supabase.',
      ),
      'ref-1',
    );
    expect(failure.blame).toBe('user_provider_account');
    expect(failure.remedy).toMatch(/upgrade on supabase/i);
    expect(failure.paused).toBe(true);
  });

  it('blames the provider for a 5xx and the platform for a 4xx', () => {
    expect(classifyFailure(new ProviderHttpError('github', 503, 'down'), 'r').blame).toBe(
      'provider_outage',
    );
    const platform = classifyFailure(new ProviderHttpError('github', 422, 'bad request'), 'r');
    expect(platform.blame).toBe('platform');
    expect(platform.incidentRef).toBe('r');
  });

  it('keeps a credential out of a rendered failure', () => {
    const failure = classifyFailure(
      new ProviderHttpError(
        'github',
        401,
        'bad credentials gho_16C7e42F292c6912E7710c838347Ae178B4a',
      ),
      'r',
    );
    expect(failure.cause).not.toContain('gho_16C7');
    expect(failure.cause).toContain('[redacted]');
  });

  it('never blames the user for an unexpected error', () => {
    const failure = classifyFailure(new TypeError('undefined is not a function'), 'ref-9');
    expect(failure).toMatchObject({ blame: 'platform', incidentRef: 'ref-9' });
    expect(failure.cause).not.toContain('undefined is not a function');
  });
});

describe('backoff', () => {
  it('grows with each attempt and stays jittered', () => {
    const low = backoffMs(1, () => 0);
    const high = backoffMs(1, () => 1);
    expect(low).toBeLessThan(high);
    expect(backoffMs(3, () => 0)).toBeGreaterThan(backoffMs(1, () => 0));
  });

  it('is capped so a stuck step keeps checking without hammering', () => {
    expect(backoffMs(20, () => 1)).toBeLessThanOrEqual(15 * 60_000);
  });
});

describe.skipIf(!databaseUrl)('step machine', () => {
  let db: Database;
  let userId: string;
  let sandboxId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 4 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 100000)),
        githubLogin: 'prov-test',
      })
      .returning();
    userId = user!.id;
    const [sandbox] = await db
      .insert(sandboxes)
      .values({ userId, name: 'sandbox', slug: `sandbox-${randomBytes(4).toString('hex')}` })
      .returning();
    sandboxId = sandbox!.id;
    await ensureSteps({ db }, sandboxId);
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'prov-test'));
  });

  it('starts dependent steps blocked with a reason, and roots pending', async () => {
    const steps = await listSteps({ db }, sandboxId);
    const byId = Object.fromEntries(steps.map((step) => [step.id, step]));

    expect(byId.github_repo!.state).toBe('pending');
    expect(byId.supabase_project!.state).toBe('pending');
    expect(byId.railway_service!.state).toBe('blocked');
    expect(byId.railway_service!.blockedReason).toMatch(/repository has to exist/i);
    expect(byId.domain_verify!.state).toBe('blocked');
  });

  it('does not claim a step whose prerequisites are unmet', async () => {
    const claimed: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const row = await claimNextStep({ db }, { sandboxId });
      if (row) claimed.push(row.step);
    }
    // Only the two root steps are runnable at the start.
    expect(new Set(claimed)).toEqual(new Set(['github_repo', 'supabase_project']));
  });

  it('unblocks dependents when a step succeeds', async () => {
    const row = (await claimNextStep({ db }, { sandboxId }))!;
    const first = row.step === 'github_repo' ? row : (await claimNextStep({ db }, { sandboxId }))!;

    await succeedStep({ db }, { stepId: first.id, sandboxId, resourceRef: 'owner/repo' });

    const steps = await listSteps({ db }, sandboxId);
    const railway = steps.find((step) => step.id === 'railway_service');
    expect(railway?.state).toBe('pending');
    expect(railway?.blockedReason).toBeNull();
  });

  it('never hands the same step to two workers', async () => {
    const [first, second] = await Promise.all([claimNextStep({ db }), claimNextStep({ db })]);
    expect(first?.id).not.toBe(second?.id);
  });

  it('counts attempts so backoff can grow', async () => {
    const first = (await claimNextStep({ db }, { sandboxId }))!;
    expect(first.attempt).toBe(1);

    await failStep({ db }, { row: first, error: new Error('boom') });
    await db
      .update(provisioningSteps)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(provisioningSteps.id, first.id));
    await requeueDueSteps({ db });

    const rows = await db
      .select()
      .from(provisioningSteps)
      .where(eq(provisioningSteps.id, first.id));
    expect(rows[0]!.state).toBe('pending');
  });

  it('waits for the user rather than retrying when only they can unblock it', async () => {
    const row = (await claimNextStep({ db }, { sandboxId }))!;
    await failStep(
      { db },
      { row, error: new ConnectionUnavailableError('github', 'needs_reconnect', 'reconnect me') },
    );

    const [stored] = await db
      .select()
      .from(provisioningSteps)
      .where(eq(provisioningSteps.id, row.id));
    expect(stored!.state).toBe('awaiting_user');
    expect(stored!.nextAttemptAt).toBeNull();
  });

  it('returns a step abandoned by a dead worker to the queue', async () => {
    const claimed = (await claimNextStep({ db }, { sandboxId }))!;
    // The worker died here: the row stays `running` with nobody to finish it.
    await db
      .update(provisioningSteps)
      .set({ updatedAt: new Date(Date.now() - 30 * 60_000) })
      .where(eq(provisioningSteps.id, claimed.id));

    await expect(reclaimStuckSteps({ db })).resolves.toBeGreaterThan(0);

    const [row] = await db
      .select()
      .from(provisioningSteps)
      .where(eq(provisioningSteps.id, claimed.id));
    expect(row!.state).toBe('pending');
    // The attempt is kept, so a step that keeps killing its worker still backs off.
    expect(row!.attempt).toBe(1);
  });

  it('leaves a step that is merely slow alone', async () => {
    const claimed = (await claimNextStep({ db }, { sandboxId }))!;
    await expect(reclaimStuckSteps({ db })).resolves.toBe(0);

    const [row] = await db
      .select()
      .from(provisioningSteps)
      .where(eq(provisioningSteps.id, claimed.id));
    expect(row!.state).toBe('running');
  });

  it('retries a paused step on request', async () => {
    const row = (await claimNextStep({ db }, { sandboxId }))!;
    await failStep({ db }, { row, error: new Error('boom') });

    await expect(retryStep({ db }, { sandboxId, step: row.step })).resolves.toBe(true);
    const [stored] = await db
      .select()
      .from(provisioningSteps)
      .where(eq(provisioningSteps.id, row.id));
    expect(stored!.state).toBe('pending');
    expect(stored!.failure).toBeNull();
  });

  it('shows a failure with blame and remedy on the card', async () => {
    const row = (await claimNextStep({ db }, { sandboxId }))!;
    await failStep(
      { db },
      {
        row,
        error: new UserActionRequiredError('No free slots.', 'Upgrade or pick another org.'),
      },
    );

    const steps = await listSteps({ db }, sandboxId);
    const failed = steps.find((step) => step.id === row.step);
    expect(failed?.failure).toMatchObject({
      blame: 'user_provider_account',
      remedy: 'Upgrade or pick another org.',
    });
  });
});

describe.skipIf(!databaseUrl)('idempotency', () => {
  let db: Database;
  let sandboxId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 2 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 100000)),
        githubLogin: 'idem-test',
      })
      .returning();
    const [sandbox] = await db
      .insert(sandboxes)
      .values({ userId: user!.id, name: 's', slug: `idem-${randomBytes(4).toString('hex')}` })
      .returning();
    sandboxId = sandbox!.id;
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'idem-test'));
  });

  it('creates when nothing exists, and records it', async () => {
    const create = vi.fn(async () => ({
      externalId: 'repo-1',
      url: 'https://example.test/repo-1',
    }));
    const result = await reconcileOrCreate({
      db,
      sandboxId,
      kind: 'github_repo',
      find: async () => null,
      create,
    });

    expect(result.origin).toBe('created');
    const [row] = await db
      .select()
      .from(sandboxResources)
      .where(eq(sandboxResources.sandboxId, sandboxId));
    expect(row!.externalId).toBe('repo-1');
  });

  it('reuses what it already recorded instead of asking the provider', async () => {
    const create = vi.fn(async () => ({ externalId: 'repo-1' }));
    const find = vi.fn(async () => null);
    await reconcileOrCreate({ db, sandboxId, kind: 'github_repo', find, create });
    const again = await reconcileOrCreate({ db, sandboxId, kind: 'github_repo', find, create });

    expect(again.origin).toBe('recorded');
    expect(create).toHaveBeenCalledOnce();
    expect(find).toHaveBeenCalledOnce();
  });

  it('adopts a resource created by a lost response instead of making a second one', async () => {
    // The provider created it, our response never arrived, nothing was recorded.
    const create = vi.fn(async () => ({ externalId: 'should-not-be-called' }));
    const result = await reconcileOrCreate({
      db,
      sandboxId,
      kind: 'github_repo',
      find: async () => ({ externalId: 'repo-from-provider' }),
      create,
    });

    expect(result.origin).toBe('adopted');
    expect(create).not.toHaveBeenCalled();
    expect(result.resource.externalId).toBe('repo-from-provider');
  });

  it('records at most one resource per kind under concurrency', async () => {
    await Promise.all(
      Array.from({ length: 4 }, () =>
        reconcileOrCreate({
          db,
          sandboxId,
          kind: 'github_repo',
          find: async () => ({ externalId: 'repo-1' }),
          create: async () => ({ externalId: 'repo-1' }),
        }),
      ),
    );

    const rows = await db
      .select()
      .from(sandboxResources)
      .where(eq(sandboxResources.sandboxId, sandboxId));
    expect(rows).toHaveLength(1);
  });
});

describe.skipIf(!databaseUrl)('resource tracking', () => {
  let db: Database;
  let sandboxId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 2 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 100000)),
        githubLogin: 'forget-test',
      })
      .returning();
    const [sandbox] = await db
      .insert(sandboxes)
      .values({ userId: user!.id, name: 's', slug: `forget-${randomBytes(4).toString('hex')}` })
      .returning();
    sandboxId = sandbox!.id;
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'forget-test'));
  });

  it('reports when a resource was first recorded, so a wait can be bounded', async () => {
    await reconcileOrCreate({
      db,
      sandboxId,
      kind: 'cloudflare_record',
      find: async () => null,
      create: async () => ({ externalId: 'record-1' }),
    });

    const found = await findResource(db, sandboxId, 'cloudflare_record');
    expect(found?.createdAt).toBeInstanceOf(Date);
  });

  it('forgets a resource without disturbing the provider, so a rebind creates a new one', async () => {
    await reconcileOrCreate({
      db,
      sandboxId,
      kind: 'cloudflare_record',
      find: async () => null,
      create: async () => ({ externalId: 'old-host-record', metadata: { fqdn: 'old.example' } }),
    });

    await forgetResource(db, sandboxId, 'cloudflare_record');
    expect(await findResource(db, sandboxId, 'cloudflare_record')).toBeNull();

    const rebound = await reconcileOrCreate({
      db,
      sandboxId,
      kind: 'cloudflare_record',
      find: async () => null,
      create: async () => ({ externalId: 'new-host-record', metadata: { fqdn: 'new.example' } }),
    });
    expect(rebound.origin).toBe('created');
    expect(rebound.resource.externalId).toBe('new-host-record');
  });
});

describe.skipIf(!databaseUrl)('runner', () => {
  let db: Database;
  let sandboxId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 2 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 100000)),
        githubLogin: 'runner-test',
      })
      .returning();
    const [sandbox] = await db
      .insert(sandboxes)
      .values({ userId: user!.id, name: 's', slug: `run-${randomBytes(4).toString('hex')}` })
      .returning();
    sandboxId = sandbox!.id;
    await ensureSteps({ db }, sandboxId);
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'runner-test'));
  });

  it('runs a step and records what it produced', async () => {
    const runner = createRunner({
      db,
      log,
      sandboxId,
      handlers: { github_repo: async () => ({ resourceRef: 'octocat/sandbox' }) },
    });

    await runner.runOnce();
    await runner.runOnce();

    const steps = await listSteps({ db }, sandboxId);
    const repo = steps.find((step) => step.id === 'github_repo');
    expect(repo?.state).toBe('succeeded');
    expect(repo?.resourceRef).toBe('octocat/sandbox');
  });

  it('reports nothing to do when every runnable step is done', async () => {
    const runner = createRunner({
      db,
      log,
      sandboxId,
      handlers: {
        github_repo: async () => ({}),
        supabase_project: async () => ({}),
        railway_service: async () => ({}),
        railway_variables: async () => ({}),
        first_deploy: async () => ({}),
        supabase_bucket: async () => ({}),
        cloudflare_dns: async () => ({}),
        domain_verify: async () => ({}),
      },
    });

    for (let i = 0; i < 20; i += 1) {
      if (!(await runner.runOnce())) break;
    }

    await expect(runner.runOnce()).resolves.toBe(false);
    const steps = await listSteps({ db }, sandboxId);
    expect(steps.every((step) => step.state === 'succeeded')).toBe(true);
  });

  it('marks a step failed when its handler throws, and keeps going', async () => {
    const runner = createRunner({
      db,
      log,
      sandboxId,
      handlers: {
        github_repo: async () => {
          throw new Error('github said no');
        },
        supabase_project: async () => ({}),
      },
    });

    await runner.runOnce();
    await runner.runOnce();

    const steps = await listSteps({ db }, sandboxId);
    expect(steps.find((s) => s.id === 'github_repo')?.state).toBe('failed');
    expect(steps.find((s) => s.id === 'supabase_project')?.state).toBe('succeeded');
  });

  it('leaves steps it cannot execute alone instead of burning their attempts', async () => {
    const runner = createRunner({ db, log, sandboxId, handlers: {} });

    await expect(runner.runOnce()).resolves.toBe(false);

    const steps = await listSteps({ db }, sandboxId);
    expect(steps.some((step) => step.state === 'failed')).toBe(false);
    expect(steps.find((step) => step.id === 'github_repo')?.state).toBe('pending');
  });

  it('claims only the steps it has a handler for', async () => {
    const runner = createRunner({
      db,
      log,
      sandboxId,
      handlers: { supabase_project: async () => ({}) },
    });

    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(false);

    const steps = await listSteps({ db }, sandboxId);
    expect(steps.find((step) => step.id === 'supabase_project')?.state).toBe('succeeded');
    expect(steps.find((step) => step.id === 'github_repo')?.state).toBe('pending');
  });
});
