import { randomBytes } from 'node:crypto';
import type { TargetChoice } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { callProvider, type CredentialDeps } from '../oauth/credentials.js';
import { ChoiceRequiredError, ProviderNotReadyError, UserActionRequiredError } from './errors.js';
import { findResource, reconcileOrCreate } from './idempotency.js';
import type { StepContext, StepOutcome } from './runner.js';
import { findSelection, saveSelection } from './selections.js';
import { supabaseRequest } from './supabase-api.js';
import type { SecretCipher } from '../lib/crypto.js';
import { sandboxSecrets } from './secrets.js';

/** Supabase provisions projects on its own schedule; this is how long we are willing to wait. */
const READY_TIMEOUT_MS = 20 * 60_000;
const POLL_INTERVAL_MS = 20_000;

export interface SupabaseProvisioningDeps extends CredentialDeps {
  db: Database;
  cipher: SecretCipher;
  /** Supabase requires exactly one of region or region_selection; we send the region. */
  defaultRegion?: string;
  fetchImpl?: typeof globalThis.fetch;
}

interface Organization {
  id: string;
  name: string;
}

interface Project {
  id: string;
  name: string;
  region?: string;
  status: string;
}

export async function listSupabaseOrganizations(
  deps: SupabaseProvisioningDeps,
  userId: string,
): Promise<TargetChoice[]> {
  const organizations = await callProvider(
    deps,
    { userId, provider: 'supabase' },
    async (token) => {
      const { body } = await supabaseRequest<Organization[]>(
        token,
        { path: '/organizations' },
        deps.fetchImpl,
      );
      return body ?? [];
    },
  );

  return organizations.map((organization) => ({
    id: organization.id,
    label: organization.name,
    detail: null,
  }));
}

export function createSupabaseProjectStep(deps: SupabaseProvisioningDeps) {
  const fetchImpl = deps.fetchImpl;

  return async function provisionProject(context: StepContext): Promise<StepOutcome> {
    let selection = await findSelection(deps.db, context.sandboxId, 'supabase');
    if (!selection) {
      const choices = await listSupabaseOrganizations(deps, context.userId);
      if (choices.length === 0) {
        throw new UserActionRequiredError(
          'This Supabase account has no organization to create a project in.',
          'Create an organization on Supabase, then retry.',
        );
      }
      // With one organization there is nothing to decide, and Supabase charges nothing for
      // asking; Railway, which bills the choice, always asks (specs/supabase-storage-provisioning).
      if (choices.length === 1) {
        const only = choices[0]!;
        await saveSelection(deps.db, context.sandboxId, 'supabase', only);
        selection = { targetId: only.id, targetLabel: only.label };
      } else {
        throw new ChoiceRequiredError(
          'Choose the Supabase organization that will hold this sandbox’s storage project.',
        );
      }
    }

    return callProvider(deps, { userId: context.userId, provider: 'supabase' }, async (token) => {
      const project = await reconcileOrCreate({
        db: deps.db,
        sandboxId: context.sandboxId,
        kind: 'supabase_project',

        async find() {
          const { body } = await supabaseRequest<Project[]>(
            token,
            { path: '/projects' },
            fetchImpl,
          );
          const match = (body ?? []).find((candidate) => candidate.name === context.slug);
          return match ? describe(match) : null;
        },

        async create() {
          // Generated, never shown, never reused: nothing in the product needs it, and Supabase
          // requires one to exist.
          const password = randomBytes(24).toString('base64url');
          const { body } = await supabaseRequest<Project>(
            token,
            {
              method: 'POST',
              path: '/projects',
              body: {
                name: context.slug,
                organization_slug: selection.targetId,
                db_pass: password,
                region: deps.defaultRegion ?? 'eu-central-1',
              },
            },
            fetchImpl,
          );
          if (!body) throw new Error('Supabase accepted the request but returned no project');

          await sandboxSecrets.put(deps, context.sandboxId, 'supabase_db_password', password);
          return describe(body);
        },
      });

      const ref = project.resource.externalId;
      const { body: current } = await supabaseRequest<Project>(
        token,
        { path: `/projects/${ref}` },
        fetchImpl,
      );

      if (current?.status !== 'ACTIVE_HEALTHY') {
        const startedAt = await createdAtOf(deps.db, context.sandboxId);
        if (Date.now() - startedAt > READY_TIMEOUT_MS) {
          throw new UserActionRequiredError(
            `Supabase project ${ref} has not become healthy in ${Math.round(READY_TIMEOUT_MS / 60_000)} minutes; it reports ${current?.status ?? 'an unknown state'}.`,
            'Check the project on Supabase, then retry.',
          );
        }
        throw new ProviderNotReadyError(
          new Date(Date.now() + POLL_INTERVAL_MS),
          `Supabase is still provisioning the project (${current?.status ?? 'unknown'}).`,
        );
      }

      return { resourceRef: ref };
    });
  };

  async function createdAtOf(db: Database, sandboxId: string): Promise<number> {
    const recorded = await findResource(db, sandboxId, 'supabase_project');
    const createdAt = recorded?.metadata?.createdAt;
    return typeof createdAt === 'number' ? createdAt : Date.now();
  }
}

function describe(project: Project) {
  return {
    externalId: project.id,
    url: `https://supabase.com/dashboard/project/${project.id}`,
    metadata: {
      name: project.name,
      region: project.region ?? null,
      createdAt: Date.now(),
    },
  };
}
