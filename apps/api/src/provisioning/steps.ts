import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { StepId, StepState, StepView } from '@zerotomvp/contract';
import { stepIds } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { provisioningSteps, sandboxResources } from '../db/schema.js';
import { recordAudit } from '../lib/audit.js';
import {
  backoffMs,
  ChoiceRequiredError,
  classifyFailure,
  ProviderNotReadyError,
} from './errors.js';
import { orderedSteps, stepGraph } from './graph.js';

export interface StepDeps {
  db: Database;
  now?: () => Date;
}

export type StepRow = typeof provisioningSteps.$inferSelect;

/** Every sandbox owns a row per step from the moment it exists, so the page is never empty. */
export async function ensureSteps(
  { db, now = () => new Date() }: StepDeps,
  sandboxId: string,
): Promise<void> {
  await db
    .insert(provisioningSteps)
    .values(
      stepIds.map((step) => ({
        sandboxId,
        step,
        state: (stepGraph[step].dependsOn.length ? 'blocked' : 'pending') as StepState,
        blockedReason: stepGraph[step].dependsOn.length ? stepGraph[step].blockedReason : null,
        updatedAt: now(),
      })),
    )
    .onConflictDoNothing();
}

/**
 * Recomputes which steps may run. Kept as a recompute rather than an event chain: after a crash
 * the truth is whatever the rows say, not what someone remembered to publish.
 */
export async function refreshReadiness(
  { db, now = () => new Date() }: StepDeps,
  sandboxId: string,
): Promise<void> {
  const rows = await db
    .select()
    .from(provisioningSteps)
    .where(eq(provisioningSteps.sandboxId, sandboxId));
  const byStep = new Map(rows.map((row) => [row.step, row]));

  for (const step of orderedSteps) {
    const row = byStep.get(step);
    if (!row || row.state !== 'blocked') continue;

    const unmet = stepGraph[step].dependsOn.filter(
      (dependency) => byStep.get(dependency)?.state !== 'succeeded',
    );
    if (unmet.length === 0) {
      await db
        .update(provisioningSteps)
        .set({ state: 'pending', blockedReason: null, updatedAt: now() })
        .where(eq(provisioningSteps.id, row.id));
    }
  }
}

/**
 * Claims one runnable step for this worker. `FOR UPDATE SKIP LOCKED` is what makes two workers
 * safe: the loser skips the row instead of waiting, so no step is ever executed twice.
 */
export async function claimNextStep(
  { db, now = () => new Date() }: StepDeps,
  scope: { sandboxId?: string; steps?: readonly StepId[] } = {},
): Promise<StepRow | null> {
  // Claiming a step nobody can execute would burn its attempts on a platform gap.
  if (scope.steps && scope.steps.length === 0) return null;
  // Raw SQL bypasses drizzle's column mapping, so timestamps are passed as ISO text and cast.
  const current = now().toISOString();
  const rows = await db.execute<StepRow>(sql`
    with claimed as (
      select id from ${provisioningSteps}
      where state = 'pending'
        and (next_attempt_at is null or next_attempt_at <= ${current}::timestamptz)
        ${scope.sandboxId ? sql`and sandbox_id = ${scope.sandboxId}::uuid` : sql``}
        ${
          scope.steps
            ? sql`and step in ${sql`(${sql.join(
                scope.steps.map((step) => sql`${step}`),
                sql`, `,
              )})`}`
            : sql``
        }
      order by updated_at
      for update skip locked
      limit 1
    )
    update ${provisioningSteps} as s
    set state = 'running',
        started_at = ${current}::timestamptz,
        updated_at = ${current}::timestamptz,
        attempt = s.attempt + 1
    from claimed
    where s.id = claimed.id
    returning s.*
  `);

  const row = (rows as unknown as StepRow[])[0] ?? null;
  return row ? normalizeRow(row) : null;
}

/** Postgres returns snake_case; the rest of the code speaks the schema's camelCase. */
function normalizeRow(row: Record<string, unknown>): StepRow {
  const value = row as Record<string, unknown> & Partial<StepRow>;
  return {
    id: String(value.id),
    sandboxId: String(value.sandbox_id ?? value.sandboxId),
    step: (value.step ?? value.step) as StepId,
    state: value.state as StepState,
    attempt: Number(value.attempt),
    nextAttemptAt: toDate(value.next_attempt_at ?? value.nextAttemptAt),
    resourceRef: (value.resource_ref ?? value.resourceRef ?? null) as string | null,
    blockedReason: (value.blocked_reason ?? value.blockedReason ?? null) as string | null,
    choicePrompt: (value.choice_prompt ?? value.choicePrompt ?? null) as string | null,
    failure: (value.failure ?? null) as Record<string, unknown> | null,
    startedAt: toDate(value.started_at ?? value.startedAt),
    finishedAt: toDate(value.finished_at ?? value.finishedAt),
    updatedAt: toDate(value.updated_at ?? value.updatedAt) ?? new Date(),
  };
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  return value instanceof Date ? value : new Date(String(value));
}

export async function succeedStep(
  { db, now = () => new Date() }: StepDeps,
  args: { stepId: string; sandboxId: string; step?: StepId; resourceRef?: string | null },
): Promise<void> {
  await db
    .update(provisioningSteps)
    .set({
      state: 'succeeded',
      resourceRef: args.resourceRef ?? null,
      failure: null,
      nextAttemptAt: null,
      finishedAt: now(),
      updatedAt: now(),
    })
    .where(eq(provisioningSteps.id, args.stepId));
  await refreshReadiness({ db, now }, args.sandboxId);

  // Storage finished after hosting: the app is running without the variables it was promised.
  if (args.step === 'supabase_bucket') {
    await retryStep({ db, now }, { sandboxId: args.sandboxId, step: 'railway_variables' });
  }
}

export async function failStep(
  { db, now = () => new Date() }: StepDeps,
  args: { row: StepRow; error: unknown },
): Promise<void> {
  // Waiting for a decision is not a failure: no attempt is spent and nothing is blamed.
  if (args.error instanceof ChoiceRequiredError) {
    await db
      .update(provisioningSteps)
      .set({
        state: 'awaiting_choice',
        choicePrompt: args.error.prompt,
        failure: null,
        nextAttemptAt: null,
        updatedAt: now(),
      })
      .where(eq(provisioningSteps.id, args.row.id));
    return;
  }

  // Waiting on a provider is not an attempt: the count is given back so a long provisioning
  // does not exhaust the backoff before it ever fails.
  if (args.error instanceof ProviderNotReadyError) {
    await db
      .update(provisioningSteps)
      .set({
        state: 'waiting_on_provider',
        attempt: Math.max(0, args.row.attempt - 1),
        nextAttemptAt: args.error.retryAfter,
        blockedReason: args.error.message,
        failure: null,
        updatedAt: now(),
      })
      .where(eq(provisioningSteps.id, args.row.id));
    return;
  }

  const incidentRef = randomUUID().slice(0, 8);
  const failure = classifyFailure(args.error, incidentRef);

  // A paused step waits for the user; a retryable one comes back on its own schedule.
  const nextAttemptAt = failure.paused
    ? null
    : failure.retryAfter
      ? new Date(failure.retryAfter)
      : new Date(now().getTime() + backoffMs(args.row.attempt));

  await db
    .update(provisioningSteps)
    .set({
      state: failure.paused ? 'awaiting_user' : 'failed',
      failure: failure as unknown as Record<string, unknown>,
      nextAttemptAt,
      finishedAt: now(),
      updatedAt: now(),
    })
    .where(eq(provisioningSteps.id, args.row.id));

  await recordAudit(db, {
    action: 'step.state_changed',
    sandboxId: args.row.sandboxId,
    provider: stepGraph[args.row.step].provider,
    succeeded: false,
    detail: {
      step: args.row.step,
      blame: failure.blame,
      cause: failure.cause,
      incidentRef,
      // Users are told something generic for a platform fault; whoever has to fix it needs the
      // actual message, and the audit log is where operators - not users - can read it.
      error: args.error instanceof Error ? args.error.message : String(args.error),
    },
  });
}

/** A retry puts a failed step back in line without waiting out its backoff. */
export async function retryStep(
  { db, now = () => new Date() }: StepDeps,
  args: { sandboxId: string; step: StepId },
): Promise<boolean> {
  const rows = await db
    .update(provisioningSteps)
    .set({ state: 'pending', nextAttemptAt: null, failure: null, updatedAt: now() })
    .where(
      and(
        eq(provisioningSteps.sandboxId, args.sandboxId),
        eq(provisioningSteps.step, args.step),
        inArray(provisioningSteps.state, ['failed', 'awaiting_user', 'awaiting_choice']),
      ),
    )
    .returning({ id: provisioningSteps.id });
  return rows.length > 0;
}

/**
 * A worker that died mid-step leaves the row `running` and nobody would ever claim it again.
 * Returning it to the queue is what makes provisioning survive a restart (specs/project-workspace:
 * a step continues unaffected when the user leaves, and the platform may restart under them).
 * The attempt is already counted, so a step that reliably kills its worker still backs off.
 */
export async function reclaimStuckSteps(
  { db, now = () => new Date() }: StepDeps,
  { staleAfterMs = 15 * 60_000 }: { staleAfterMs?: number } = {},
): Promise<number> {
  const cutoff = new Date(now().getTime() - staleAfterMs);
  const rows = await db
    .update(provisioningSteps)
    .set({ state: 'pending', updatedAt: now() })
    .where(
      and(
        eq(provisioningSteps.state, 'running'),
        sql`${provisioningSteps.updatedAt} < ${cutoff.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: provisioningSteps.id });
  return rows.length;
}

/** Steps whose backoff or provider wait has elapsed become runnable again. */
export async function requeueDueSteps({ db, now = () => new Date() }: StepDeps): Promise<number> {
  const rows = await db
    .update(provisioningSteps)
    .set({ state: 'pending', blockedReason: null, updatedAt: now() })
    .where(
      and(
        inArray(provisioningSteps.state, ['failed', 'waiting_on_provider']),
        sql`${provisioningSteps.nextAttemptAt} is not null`,
        sql`${provisioningSteps.nextAttemptAt} <= ${now().toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: provisioningSteps.id });
  return rows.length;
}

export async function listSteps({ db }: StepDeps, sandboxId: string): Promise<StepView[]> {
  const [steps, resources] = await Promise.all([
    db.select().from(provisioningSteps).where(eq(provisioningSteps.sandboxId, sandboxId)),
    db.select().from(sandboxResources).where(eq(sandboxResources.sandboxId, sandboxId)),
  ]);

  const urlByRef = new Map(resources.map((resource) => [resource.externalId, resource.url]));
  const byStep = new Map(steps.map((row) => [row.step, row]));

  return orderedSteps.map((step) => {
    const row = byStep.get(step);
    return {
      id: step,
      provider: stepGraph[step].provider,
      state: (row?.state ?? 'blocked') as StepState,
      resourceRef: row?.resourceRef ?? null,
      resourceUrl: row?.resourceRef ? (urlByRef.get(row.resourceRef) ?? null) : null,
      blockedReason: row?.blockedReason ?? null,
      choicePrompt: row?.choicePrompt ?? null,
      failure: (row?.failure ?? null) as StepView['failure'],
      updatedAt: (row?.updatedAt ?? new Date()).toISOString(),
    };
  });
}
