import { desc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { deployEvents } from '../db/schema.js';
import { callProvider } from '../oauth/credentials.js';
import { ProviderNotReadyError, UserActionRequiredError } from './errors.js';
import { findResource } from './idempotency.js';
import { railwayQuery } from './railway-api.js';
import { environmentIdFor, type RailwayProvisioningDeps } from './railway-service.js';
import type { StepContext, StepOutcome } from './runner.js';

const POLL_INTERVAL_MS = 20_000;
const DEPLOY_TIMEOUT_MS = 20 * 60_000;

interface Deployment {
  id: string;
  status: string;
  createdAt: string;
  meta?: { commitHash?: string } | null;
}

/** Railway's vocabulary, mapped to the three things a person needs to know. */
function readState(status: string): 'building' | 'running' | 'failed' {
  if (['SUCCESS'].includes(status)) return 'running';
  if (['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED'].includes(status)) return 'failed';
  return 'building';
}

export function createFirstDeployStep(deps: RailwayProvisioningDeps) {
  const fetchImpl = deps.fetchImpl;

  return async function awaitFirstDeploy(context: StepContext): Promise<StepOutcome> {
    const service = await findResource(deps.db, context.sandboxId, 'railway_service');
    const project = await findResource(deps.db, context.sandboxId, 'railway_project');
    if (!service || !project)
      throw new Error('hosting must exist before a deployment can be watched');
    const environmentId = await environmentIdFor(deps, {
      sandboxId: context.sandboxId,
      userId: context.userId,
    });

    const latest = await callProvider(
      deps,
      { userId: context.userId, provider: 'railway' },
      async (token) => {
        const data = await railwayQuery<{
          deployments: { edges: { node: Deployment }[] };
        }>(
          token,
          `query($p:String!,$e:String!,$s:String!){
             deployments(first:1, input:{projectId:$p, environmentId:$e, serviceId:$s}){
               edges { node { id status createdAt meta } }
             }
           }`,
          { p: project.externalId, e: environmentId, s: service.externalId },
          fetchImpl,
        );
        return data.deployments.edges[0]?.node ?? null;
      },
    );

    if (!latest) {
      throw new ProviderNotReadyError(
        new Date(Date.now() + POLL_INTERVAL_MS),
        'Waiting for the hosting provider to start the first build.',
      );
    }

    await recordDeployEvent(deps.db, context.sandboxId, latest);

    const state = readState(latest.status);
    const logsUrl = `https://railway.com/project/${project.externalId}/service/${service.externalId}`;

    if (state === 'failed') {
      throw new UserActionRequiredError(
        `The deployment finished as ${latest.status}.`,
        `Read the build log on Railway (${logsUrl}), fix the commit, and push again.`,
      );
    }

    if (state === 'building') {
      if (Date.now() - new Date(latest.createdAt).getTime() > DEPLOY_TIMEOUT_MS) {
        throw new UserActionRequiredError(
          `The deployment has been ${latest.status.toLowerCase()} for over ${Math.round(DEPLOY_TIMEOUT_MS / 60_000)} minutes.`,
          `Check the build log on Railway (${logsUrl}).`,
        );
      }
      throw new ProviderNotReadyError(
        new Date(Date.now() + POLL_INTERVAL_MS),
        `The hosting provider is building your sandbox (${latest.status.toLowerCase()}).`,
      );
    }

    return { resourceRef: latest.id };
  };
}

/** One row per observed transition, so the page can show history rather than a single state. */
async function recordDeployEvent(
  db: Database,
  sandboxId: string,
  deployment: Deployment,
): Promise<void> {
  const [previous] = await db
    .select()
    .from(deployEvents)
    .where(eq(deployEvents.sandboxId, sandboxId))
    .orderBy(desc(deployEvents.createdAt))
    .limit(1);

  const status =
    readState(deployment.status) === 'running'
      ? ('running' as const)
      : readState(deployment.status) === 'failed'
        ? ('crashed' as const)
        : ('deploy_requested' as const);

  if (previous?.status === status && previous.message === deployment.id) return;

  await db.insert(deployEvents).values({
    sandboxId,
    status,
    commitSha: deployment.meta?.commitHash ?? null,
    message: deployment.id,
  });
}
