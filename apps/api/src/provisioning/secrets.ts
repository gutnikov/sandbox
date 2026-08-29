import { and, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { sandboxSecrets as table } from '../db/schema.js';
import type { SecretCipher } from '../lib/crypto.js';

export interface SecretStoreDeps {
  db: Database;
  cipher: SecretCipher;
}

/** Sandbox-scoped secrets. Written by the step that learns them, read only by steps that need them. */
export const sandboxSecrets = {
  async put(
    { db, cipher }: SecretStoreDeps,
    sandboxId: string,
    name: string,
    value: string,
  ): Promise<void> {
    const { dataKey, wrappedKey } = cipher.createDataKey();
    const values = {
      sandboxId,
      name,
      valueCt: cipher.seal(dataKey, value),
      dataKeyCt: wrappedKey,
      updatedAt: new Date(),
    };
    await db
      .insert(table)
      .values(values)
      .onConflictDoUpdate({ target: [table.sandboxId, table.name], set: values });
  },

  async get(
    { db, cipher }: SecretStoreDeps,
    sandboxId: string,
    name: string,
  ): Promise<string | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(and(eq(table.sandboxId, sandboxId), eq(table.name, name)));
    return row ? cipher.open(cipher.unwrapDataKey(row.dataKeyCt), row.valueCt) : null;
  },
};
