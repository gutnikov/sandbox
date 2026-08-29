import { eq } from 'drizzle-orm';
import type { StepId } from '@zerotomvp/contract';
import { ChoiceRequiredError } from './errors.js';
import type { Database } from '../db/client.js';
import { sandboxes } from '../db/schema.js';
import type { Logger } from '../lib/logger.js';
import {
  claimNextStep,
  failStep,
  reclaimStuckSteps,
  requeueDueSteps,
  succeedStep,
  type StepRow,
} from './steps.js';

export interface StepContext {
  sandboxId: string;
  userId: string;
  slug: string;
  attempt: number;
}

export interface StepOutcome {
  /** Identifier of what the step produced, shown on the card. */
  resourceRef?: string | null;
}

export type StepHandler = (context: StepContext) => Promise<StepOutcome>;

export interface RunnerDeps {
  db: Database;
  log: Logger;
  handlers: Partial<Record<StepId, StepHandler>>;
  now?: () => Date;
  /** How often the loop looks for work when idle. */
  intervalMs?: number;
  /** Narrows the loop to one sandbox - used to push a retried sandbox forward immediately. */
  sandboxId?: string;
  /** How long a step may stay `running` before it is assumed abandoned. */
  staleAfterMs?: number;
}

export interface Runner {
  /** Runs at most one step. Returns false when there was nothing to do. */
  runOnce(): Promise<boolean>;
  start(): void;
  stop(): Promise<void>;
}

export function createRunner(deps: RunnerDeps): Runner {
  const {
    db,
    log,
    handlers,
    now = () => new Date(),
    intervalMs = 2000,
    sandboxId,
    staleAfterMs,
  } = deps;
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let inFlight: Promise<unknown> = Promise.resolve();

  async function execute(row: StepRow): Promise<void> {
    const handler = handlers[row.step];
    if (!handler) {
      // Unreachable while claiming filters by handler, but a step must never sit `running`.
      await failStep({ db, now }, { row, error: new Error(`no handler for step ${row.step}`) });
      return;
    }

    const [sandbox] = await db.select().from(sandboxes).where(eq(sandboxes.id, row.sandboxId));
    if (!sandbox) {
      await failStep({ db, now }, { row, error: new Error('sandbox disappeared') });
      return;
    }

    try {
      const outcome = await handler({
        sandboxId: row.sandboxId,
        userId: sandbox.userId,
        slug: sandbox.slug,
        attempt: row.attempt,
      });
      await succeedStep(
        { db, now },
        {
          stepId: row.id,
          sandboxId: row.sandboxId,
          step: row.step,
          resourceRef: outcome.resourceRef ?? null,
        },
      );
      log.info({ step: row.step, sandboxId: row.sandboxId }, 'step succeeded');
    } catch (error) {
      await failStep({ db, now }, { row, error });
      if (error instanceof ChoiceRequiredError) {
        // Not a failure: the step is parked until the user decides.
        log.info({ step: row.step, sandboxId: row.sandboxId }, 'step is waiting for a choice');
      } else {
        log.warn({ err: error, step: row.step, sandboxId: row.sandboxId }, 'step failed');
      }
    }
  }

  async function runOnce(): Promise<boolean> {
    const reclaimed = await reclaimStuckSteps({ db, now }, { staleAfterMs });
    if (reclaimed) log.warn({ reclaimed }, 'returned abandoned steps to the queue');
    await requeueDueSteps({ db, now });
    const row = await claimNextStep(
      { db, now },
      { sandboxId, steps: Object.keys(handlers) as StepId[] },
    );
    if (!row) return false;
    await execute(row);
    return true;
  }

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        inFlight = runOnce()
          .catch((error: unknown) => log.error({ err: error }, 'provisioning loop failed'))
          .finally(() => {
            running = false;
          });
      }, intervalMs);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await inFlight;
    },
  };
}
