import { eq } from 'drizzle-orm';
import type { SandboxView } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { sandboxes } from '../db/schema.js';
import { recordAudit } from '../lib/audit.js';
import { ensureSteps, listSteps } from '../provisioning/steps.js';
import { listConnections, type ConnectionDeps } from '../oauth/connections.js';

export type SandboxRow = typeof sandboxes.$inferSelect;

/** One sandbox per user in this MVP, created the moment the account exists. */
export async function ensureSandbox(
  db: Database,
  args: { userId: string; login: string },
): Promise<SandboxRow> {
  const [existing] = await db.select().from(sandboxes).where(eq(sandboxes.userId, args.userId));
  if (existing) {
    await ensureSteps({ db }, existing.id);
    return existing;
  }

  const [created] = await db
    .insert(sandboxes)
    .values({
      name: 'sandbox',
      // Internal identifier, unique across the platform; the repository name is chosen against
      // GitHub separately, because only GitHub knows what is free in the user's account.
      slug: `${args.login.toLowerCase()}-sandbox`,
      userId: args.userId,
    })
    .onConflictDoNothing({ target: sandboxes.slug })
    .returning();

  if (!created) {
    const [again] = await db.select().from(sandboxes).where(eq(sandboxes.userId, args.userId));
    if (!again) throw new Error('sandbox slug is taken by another account');
    await ensureSteps({ db }, again.id);
    return again;
  }

  await ensureSteps({ db }, created.id);
  await recordAudit(db, {
    action: 'sandbox.created',
    userId: args.userId,
    sandboxId: created.id,
    detail: { slug: created.slug },
  });
  return created;
}

export async function findSandboxForUser(db: Database, userId: string): Promise<SandboxRow | null> {
  const [row] = await db.select().from(sandboxes).where(eq(sandboxes.userId, userId));
  return row ?? null;
}

/** The projection the project page polls: connections, steps and where the sandbox can be seen. */
export async function buildSandboxView(
  deps: ConnectionDeps,
  sandbox: SandboxRow,
): Promise<SandboxView> {
  const [connections, steps] = await Promise.all([
    listConnections(deps, sandbox.userId),
    listSteps({ db: deps.db }, sandbox.id),
  ]);

  const isLive =
    steps.every((step) =>
      ['railway_service', 'railway_variables', 'domain_verify', 'first_deploy'].includes(step.id)
        ? step.state === 'succeeded'
        : true,
    ) && Boolean(sandbox.liveUrl);

  const check =
    sandbox.checkState && sandbox.checkCommit
      ? {
          state: sandbox.checkState as 'passing' | 'failing' | 'running',
          commitSha: sandbox.checkCommit,
          url: sandbox.checkUrl,
        }
      : null;

  return {
    id: sandbox.id,
    name: sandbox.name,
    createdAt: sandbox.createdAt.toISOString(),
    connections,
    steps,
    liveUrl: sandbox.liveUrl,
    hostingUrl: sandbox.hostingUrl,
    isLive,
    check,
  };
}
