import { and, eq } from 'drizzle-orm';
import type { ProviderId, TargetChoice } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { sandboxSelections } from '../db/schema.js';

export interface Selection {
  targetId: string;
  targetLabel: string;
}

export async function findSelection(
  db: Database,
  sandboxId: string,
  provider: ProviderId,
): Promise<Selection | null> {
  const [row] = await db
    .select()
    .from(sandboxSelections)
    .where(
      and(eq(sandboxSelections.sandboxId, sandboxId), eq(sandboxSelections.provider, provider)),
    );
  return row ? { targetId: row.targetId, targetLabel: row.targetLabel } : null;
}

/** Changing a selection after provisioning is deliberately allowed; the step decides what it means. */
export async function saveSelection(
  db: Database,
  sandboxId: string,
  provider: ProviderId,
  choice: TargetChoice,
): Promise<void> {
  await db
    .insert(sandboxSelections)
    .values({
      sandboxId,
      provider,
      targetId: choice.id,
      targetLabel: choice.label,
    })
    .onConflictDoUpdate({
      target: [sandboxSelections.sandboxId, sandboxSelections.provider],
      set: { targetId: choice.id, targetLabel: choice.label },
    });
}
