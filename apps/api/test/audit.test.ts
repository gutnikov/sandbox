import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabase, type Database } from '../src/db/client.js';
import { auditLog, users } from '../src/db/schema.js';
import { recordAudit } from '../src/lib/audit.js';

const databaseUrl = process.env.DATABASE_URL;
const githubToken = 'gho_16C7e42F292c6912E7710c838347Ae178B4a';

describe.skipIf(!databaseUrl)('audit log', () => {
  let db: Database;
  let userId: string;

  beforeAll(async () => {
    db = createDatabase(databaseUrl!, { max: 1 });
    const [user] = await db
      .insert(users)
      .values({
        githubUserId: BigInt(Date.now()),
        githubLogin: 'audit-test',
      })
      .returning();
    userId = user!.id;
  });

  afterAll(async () => {
    if (userId) await db.delete(users).where(eq(users.id, userId));
  });

  it('records a connect, reconnect and disconnect cycle in order', async () => {
    await recordAudit(db, { action: 'connection.connect', userId, provider: 'github' });
    await recordAudit(db, { action: 'connection.reconnect', userId, provider: 'github' });
    await recordAudit(db, { action: 'connection.disconnect', userId, provider: 'github' });

    const rows = await db.select().from(auditLog).where(eq(auditLog.userId, userId));
    const actions = rows
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((row) => row.action);

    expect(actions).toEqual([
      'connection.connect',
      'connection.reconnect',
      'connection.disconnect',
    ]);
    expect(rows.every((row) => row.provider === 'github')).toBe(true);
  });

  it('redacts credential material before it reaches the audit row', async () => {
    await recordAudit(db, {
      action: 'connection.callback_rejected',
      userId,
      provider: 'github',
      succeeded: false,
      detail: { reason: 'state_reused', accessToken: githubToken, hint: `sent ${githubToken}` },
    });

    const [row] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'connection.callback_rejected'));

    const detail = row!.detail as Record<string, string>;
    expect(row!.succeeded).toBe(false);
    expect(detail.reason).toBe('state_reused');
    expect(detail.accessToken).toBe('[redacted]');
    expect(JSON.stringify(detail)).not.toContain(githubToken);
  });
});
