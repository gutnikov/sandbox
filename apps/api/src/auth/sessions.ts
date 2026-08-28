import { randomBytes } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { sessions, users } from '../db/schema.js';
import { hashSecret } from '../lib/crypto.js';

export const SESSION_COOKIE = 'z2m_session';
export const OAUTH_COOKIE = 'z2m_oauth';

/** Absolute lifetime; every request within it slides the expiry forward. */
export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Only touch the row when the expiry has drifted by more than this. */
const SLIDE_THRESHOLD_MS = 60 * 60 * 1000;

export interface SessionDeps {
  db: Database;
  now?: () => Date;
}

export interface Viewer {
  sessionId: string;
  userId: string;
  githubLogin: string;
  avatarUrl: string | null;
}

/** The browser gets the secret half; the database only ever sees its hash. */
export async function issueSession(
  { db, now = () => new Date() }: SessionDeps,
  userId: string,
): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now().getTime() + SESSION_TTL_MS);
  const [row] = await db
    .insert(sessions)
    .values({ userId, tokenHash: hashSecret(token), expiresAt })
    .returning();
  return { token, sessionId: row!.id, expiresAt };
}

export async function resolveSession(
  { db, now = () => new Date() }: SessionDeps,
  token: string | undefined,
): Promise<Viewer | null> {
  if (!token) return null;

  const current = now();
  const [row] = await db
    .select({
      sessionId: sessions.id,
      userId: sessions.userId,
      expiresAt: sessions.expiresAt,
      githubLogin: users.githubLogin,
      avatarUrl: users.avatarUrl,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, hashSecret(token)),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, current),
      ),
    );

  if (!row) return null;

  if (row.expiresAt.getTime() - current.getTime() < SESSION_TTL_MS - SLIDE_THRESHOLD_MS) {
    await db
      .update(sessions)
      .set({ lastSeenAt: current, expiresAt: new Date(current.getTime() + SESSION_TTL_MS) })
      .where(eq(sessions.id, row.sessionId));
  }

  return {
    sessionId: row.sessionId,
    userId: row.userId,
    githubLogin: row.githubLogin,
    avatarUrl: row.avatarUrl,
  };
}

/** Sign-out invalidates server-side: a stolen cookie stops working immediately. */
export async function revokeSession(
  { db, now = () => new Date() }: SessionDeps,
  token: string | undefined,
): Promise<void> {
  if (!token) return;
  await db
    .update(sessions)
    .set({ revokedAt: now() })
    .where(eq(sessions.tokenHash, hashSecret(token)));
}
