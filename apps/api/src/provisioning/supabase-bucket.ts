import { callProvider } from '../oauth/credentials.js';
import { findResource, reconcileOrCreate } from './idempotency.js';
import { railwayQuery } from './railway-api.js';
import type { StepContext, StepOutcome } from './runner.js';
import { sandboxSecrets } from './secrets.js';
import { supabaseRequest } from './supabase-api.js';
import type { SupabaseProvisioningDeps } from './supabase-project.js';
import { environmentIdFor } from './railway-service.js';

/** One bucket per sandbox, with a name the running app can rely on. */
export const BUCKET_NAME = 'sandbox';

interface ApiKey {
  name: string;
  type?: string;
  api_key: string;
}

export function createSupabaseBucketStep(deps: SupabaseProvisioningDeps) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  return async function provisionBucket(context: StepContext): Promise<StepOutcome> {
    const project = await findResource(deps.db, context.sandboxId, 'supabase_project');
    if (!project) throw new Error('the Supabase project must exist before its bucket');
    const ref = project.externalId;

    const keys = await callProvider(
      deps,
      { userId: context.userId, provider: 'supabase' },
      async (token) => {
        const { body } = await supabaseRequest<ApiKey[]>(
          token,
          { path: `/projects/${ref}/api-keys` },
          fetchImpl,
        );
        return body ?? [];
      },
    );

    // The project's Storage API parses the key as a JWT and refuses the newer opaque format
    // with "Invalid Compact JWS", so the legacy pair is what actually works today.
    const secretKey = pick(keys, ['service_role', 'secret']);
    const publishableKey = pick(keys, ['anon', 'publishable']);
    if (!secretKey || !publishableKey) {
      throw new Error('Supabase returned no usable project keys');
    }

    await sandboxSecrets.put(deps, context.sandboxId, 'supabase_secret_key', secretKey);
    await sandboxSecrets.put(deps, context.sandboxId, 'supabase_publishable_key', publishableKey);

    const projectUrl = `https://${ref}.supabase.co`;

    // Buckets live on the project's own API, not the management one: the management API lists
    // them but refuses to create (verified 2026-08-28).
    const bucket = await reconcileOrCreate({
      db: deps.db,
      sandboxId: context.sandboxId,
      kind: 'supabase_bucket',

      async find() {
        const response = await fetchImpl(`${projectUrl}/storage/v1/bucket/${BUCKET_NAME}`, {
          headers: { authorization: `Bearer ${secretKey}`, apikey: secretKey },
        });
        return response.ok ? { externalId: BUCKET_NAME } : null;
      },

      async create() {
        const response = await fetchImpl(`${projectUrl}/storage/v1/bucket`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${secretKey}`,
            apikey: secretKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: BUCKET_NAME, id: BUCKET_NAME, public: false }),
        });

        // An existing bucket is success, not a conflict: the step is meant to be repeatable.
        if (!response.ok && response.status !== 409) {
          throw new Error(
            `Supabase storage refused to create the bucket: ${(await response.text()).slice(0, 200)}`,
          );
        }
        return { externalId: BUCKET_NAME, url: `${projectUrl}/storage/v1/bucket/${BUCKET_NAME}` };
      },
    });

    await pushStorageVariables(deps, context, { projectUrl, secretKey, publishableKey });

    return { resourceRef: bucket.resource.externalId };
  };
}

function pick(keys: ApiKey[], preferred: string[]): string | null {
  for (const type of preferred) {
    const match = keys.find((key) => key.type === type || key.name === type);
    if (match?.api_key) return match.api_key;
  }
  return null;
}

/**
 * Hands the running app its storage. When hosting does not exist yet the values simply wait:
 * the hosting step writes them, so neither order of connecting leaves the app unconfigured
 * (specs/project-workspace).
 */
export async function pushStorageVariables(
  deps: SupabaseProvisioningDeps,
  context: Pick<StepContext, 'sandboxId' | 'userId'>,
  values: { projectUrl: string; secretKey: string; publishableKey: string },
): Promise<boolean> {
  const service = await findResource(deps.db, context.sandboxId, 'railway_service');
  const project = await findResource(deps.db, context.sandboxId, 'railway_project');
  // Hosting simply not being there yet is fine - the hosting step writes these later. Hosting
  // being there while its environment cannot be resolved is a fault, and must not read as done.
  if (!service || !project) return false;

  const environmentId = await environmentIdFor(
    { ...deps, targetPort: undefined },
    { sandboxId: context.sandboxId, userId: context.userId },
  );

  await callProvider(deps, { userId: context.userId, provider: 'railway' }, (token) =>
    railwayQuery(
      token,
      `mutation($input:VariableCollectionUpsertInput!){ variableCollectionUpsert(input:$input) }`,
      {
        input: {
          projectId: project.externalId,
          environmentId,
          serviceId: service.externalId,
          variables: {
            SUPABASE_URL: values.projectUrl,
            SUPABASE_SECRET_KEY: values.secretKey,
            SUPABASE_PUBLISHABLE_KEY: values.publishableKey,
            SUPABASE_BUCKET: BUCKET_NAME,
          },
        },
      },
      deps.fetchImpl,
    ),
  );
  return true;
}

/** Used by the hosting step when storage was connected first. */
export async function storageVariablesFor(
  deps: SupabaseProvisioningDeps,
  sandboxId: string,
): Promise<{ projectUrl: string; secretKey: string; publishableKey: string } | null> {
  const project = await findResource(deps.db, sandboxId, 'supabase_project');
  if (!project) return null;

  const secretKey = await sandboxSecrets.get(deps, sandboxId, 'supabase_secret_key');
  const publishableKey = await sandboxSecrets.get(deps, sandboxId, 'supabase_publishable_key');
  if (!secretKey || !publishableKey) return null;

  return { projectUrl: `https://${project.externalId}.supabase.co`, secretKey, publishableKey };
}
