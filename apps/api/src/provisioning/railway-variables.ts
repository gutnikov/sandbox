import type { StepContext, StepOutcome } from './runner.js';
import type { SupabaseProvisioningDeps } from './supabase-project.js';
import { pushStorageVariables, storageVariablesFor } from './supabase-bucket.js';

/**
 * Carries whatever the sandbox is meant to know into the running service. Storage may not exist
 * yet - connecting it later re-runs this step - so having nothing to write is success, not
 * failure.
 */
export function createRailwayVariablesStep(deps: SupabaseProvisioningDeps) {
  return async function writeVariables(context: StepContext): Promise<StepOutcome> {
    const storage = await storageVariablesFor(deps, context.sandboxId);
    if (!storage) return { resourceRef: null };

    const written = await pushStorageVariables(deps, context, storage);
    return { resourceRef: written ? 'storage' : null };
  };
}
