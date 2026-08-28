import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { users } from '../db/schema.js';

export interface GithubIdentity {
  /** GitHub's immutable numeric user id - the login is display only. */
  id: number;
  login: string;
  avatarUrl?: string | null;
}

/**
 * One GitHub identity maps to exactly one account, found by the immutable id so a user who
 * renames their login is recognized rather than duplicated (specs/platform-auth).
 */
export async function upsertGithubUser(
  db: Database,
  identity: GithubIdentity,
  now: () => Date = () => new Date(),
): Promise<{ id: string; githubLogin: string; avatarUrl: string | null; isNew: boolean }> {
  const githubUserId = BigInt(identity.id);
  const [existing] = await db.select().from(users).where(eq(users.githubUserId, githubUserId));

  if (existing) {
    const renamed =
      existing.githubLogin !== identity.login ||
      existing.avatarUrl !== (identity.avatarUrl ?? null);
    if (renamed) {
      await db
        .update(users)
        .set({
          githubLogin: identity.login,
          avatarUrl: identity.avatarUrl ?? null,
          updatedAt: now(),
        })
        .where(eq(users.id, existing.id));
    }
    return {
      id: existing.id,
      githubLogin: identity.login,
      avatarUrl: identity.avatarUrl ?? null,
      isNew: false,
    };
  }

  const [created] = await db
    .insert(users)
    .values({
      githubUserId,
      githubLogin: identity.login,
      avatarUrl: identity.avatarUrl ?? null,
    })
    .returning();

  return {
    id: created!.id,
    githubLogin: created!.githubLogin,
    avatarUrl: created!.avatarUrl,
    isNew: true,
  };
}
