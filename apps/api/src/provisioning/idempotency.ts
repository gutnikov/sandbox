import { and, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { sandboxResources } from '../db/schema.js';

export type ResourceKind = (typeof sandboxResources.$inferSelect)['kind'];

export interface ResourceRecord {
  externalId: string;
  url?: string | null;
  metadata?: Record<string, unknown>;
  /** When the platform first recorded it - the only stable clock a waiting step can trust. */
  createdAt?: Date;
}

export interface ReconcileArgs<T extends ResourceRecord> {
  db: Database;
  sandboxId: string;
  kind: ResourceKind;
  /** Provider-side lookup by the deterministic name we would have used. */
  find: () => Promise<T | null>;
  create: () => Promise<T>;
}

export interface ReconcileResult<T extends ResourceRecord> {
  resource: T | ResourceRecord;
  /** How the resource came to be: from our records, adopted from the provider, or created now. */
  origin: 'recorded' | 'adopted' | 'created';
}

/**
 * The only safe way to create anything on a provider that has no idempotency keys: look for what
 * we recorded, then for what we would have named, and only create when neither exists. This is
 * what makes a retry after a lost response adopt the resource instead of making a second one
 * (design.md decision 4).
 */
export async function reconcileOrCreate<T extends ResourceRecord>(
  args: ReconcileArgs<T>,
): Promise<ReconcileResult<T>> {
  const [recorded] = await args.db
    .select()
    .from(sandboxResources)
    .where(
      and(eq(sandboxResources.sandboxId, args.sandboxId), eq(sandboxResources.kind, args.kind)),
    );

  if (recorded) {
    return {
      origin: 'recorded',
      resource: {
        externalId: recorded.externalId,
        url: recorded.url,
        metadata: recorded.metadata,
        createdAt: recorded.createdAt,
      },
    };
  }

  const existing = await args.find();
  const resource = existing ?? (await args.create());

  await recordResource(args.db, args.sandboxId, args.kind, resource);

  return { resource, origin: existing ? 'adopted' : 'created' };
}

/** Recorded before anything else happens, so a crash right after creation is recoverable. */
export async function recordResource(
  db: Database,
  sandboxId: string,
  kind: ResourceKind,
  resource: ResourceRecord,
): Promise<void> {
  await db
    .insert(sandboxResources)
    .values({
      sandboxId,
      kind,
      externalId: resource.externalId,
      url: resource.url ?? null,
      metadata: resource.metadata ?? {},
    })
    .onConflictDoNothing({ target: [sandboxResources.sandboxId, sandboxResources.kind] });
}

/**
 * Stops tracking a resource without touching it at the provider. Used when a sandbox is pointed
 * somewhere new: what was created for the old target stays where it is.
 */
export async function forgetResource(
  db: Database,
  sandboxId: string,
  kind: ResourceKind,
): Promise<void> {
  await db
    .delete(sandboxResources)
    .where(and(eq(sandboxResources.sandboxId, sandboxId), eq(sandboxResources.kind, kind)));
}

/** Records what a resource looks like now, so a step can tell a fresh binding from an old one. */
export async function updateResource(
  db: Database,
  sandboxId: string,
  kind: ResourceKind,
  patch: { externalId?: string; url?: string | null; metadata?: Record<string, unknown> },
): Promise<void> {
  await db
    .update(sandboxResources)
    .set({
      ...(patch.externalId ? { externalId: patch.externalId } : {}),
      ...(patch.url !== undefined ? { url: patch.url } : {}),
      ...(patch.metadata ? { metadata: patch.metadata } : {}),
    })
    .where(and(eq(sandboxResources.sandboxId, sandboxId), eq(sandboxResources.kind, kind)));
}

export async function findResource(
  db: Database,
  sandboxId: string,
  kind: ResourceKind,
): Promise<ResourceRecord | null> {
  const [row] = await db
    .select()
    .from(sandboxResources)
    .where(and(eq(sandboxResources.sandboxId, sandboxId), eq(sandboxResources.kind, kind)));
  return row
    ? { externalId: row.externalId, url: row.url, metadata: row.metadata, createdAt: row.createdAt }
    : null;
}
