import type { ProviderId } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { auditLog } from '../db/schema.js';
import { redact } from './redact.js';

export type AuditAction =
  | 'connection.connect'
  | 'connection.reconnect'
  | 'connection.disconnect'
  | 'connection.needs_reconnect'
  | 'connection.callback_rejected'
  | 'step.state_changed'
  | 'sandbox.created'
  | 'deploy.requested';

export interface AuditEntry {
  action: AuditAction;
  userId?: string | null;
  sandboxId?: string | null;
  provider?: ProviderId | null;
  detail?: Record<string, unknown>;
  succeeded?: boolean;
}

/** Audit rows are written on the same connection as the change they describe. */
export async function recordAudit(db: Database, entry: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({
    action: entry.action,
    userId: entry.userId ?? null,
    sandboxId: entry.sandboxId ?? null,
    provider: entry.provider ?? null,
    detail: redact(entry.detail ?? {}),
    succeeded: entry.succeeded ?? true,
  });
}
