import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ProviderRegistry } from '@zerotomvp/providers';
import { createDatabase, type Database } from '../src/db/client.js';
import { sandboxes, users } from '../src/db/schema.js';
import { createSecretCipher } from '../src/lib/crypto.js';
import { buildSandboxView, ensureSandbox } from '../src/domain/sandboxes.js';

const databaseUrl = process.env.DATABASE_URL;
const cipher = createSecretCipher(randomBytes(32).toString('base64'));
const registry = new Proxy({} as ProviderRegistry, { get: () => ({}) }) as ProviderRegistry;

describe.skipIf(!databaseUrl)('sandbox projection', () => {
  let db: Database;
  let userId: string;

  beforeEach(async () => {
    db ??= createDatabase(databaseUrl!, { max: 1 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now() + Math.floor(Math.random() * 100000)),
        githubLogin: 'view-test',
      })
      .returning();
    userId = user!.id;
  });

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.githubLogin, 'view-test'));
  });

  it('shows every step and every provider from the moment the sandbox exists', async () => {
    const sandbox = await ensureSandbox(db, {
      userId,
      login: `view-${randomBytes(3).toString('hex')}`,
    });
    const view = await buildSandboxView({ db, cipher, registry }, sandbox);

    expect(view.steps).toHaveLength(8);
    expect(view.connections).toHaveLength(4);
    expect(view.isLive).toBe(false);
    expect(view.check).toBeNull();
  });

  it('carries the repository check once one has been observed', async () => {
    const sandbox = await ensureSandbox(db, {
      userId,
      login: `view-${randomBytes(3).toString('hex')}`,
    });
    await db
      .update(sandboxes)
      .set({
        checkState: 'failing',
        checkCommit: 'abc1234def',
        checkUrl: 'https://github.com/o/r/runs/1',
      })
      .where(eq(sandboxes.id, sandbox.id));

    const [updated] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandbox.id));
    const view = await buildSandboxView({ db, cipher, registry }, updated!);

    expect(view.check).toEqual({
      state: 'failing',
      commitSha: 'abc1234def',
      url: 'https://github.com/o/r/runs/1',
    });
  });

  it('is not live while its domain is unverified, whatever else succeeded', async () => {
    const sandbox = await ensureSandbox(db, {
      userId,
      login: `view-${randomBytes(3).toString('hex')}`,
    });
    await db
      .update(sandboxes)
      .set({ hostingUrl: 'https://x.up.railway.app' })
      .where(eq(sandboxes.id, sandbox.id));

    const [updated] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandbox.id));
    const view = await buildSandboxView({ db, cipher, registry }, updated!);

    expect(view.hostingUrl).toBe('https://x.up.railway.app');
    expect(view.liveUrl).toBeNull();
    expect(view.isLive).toBe(false);
  });
});
