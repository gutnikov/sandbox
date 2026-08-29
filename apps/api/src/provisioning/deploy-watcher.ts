import { desc, eq, isNotNull } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { deployEvents, sandboxes } from '../db/schema.js';
import { callProvider } from '../oauth/credentials.js';
import type { Logger } from '../lib/logger.js';
import { findResource } from './idempotency.js';
import { githubRequest } from './github-api.js';
import { railwayQuery } from './railway-api.js';
import type { RailwayProvisioningDeps } from './railway-service.js';

export interface DeployWatcherDeps extends RailwayProvisioningDeps {
  db: Database;
  log: Logger;
}

/**
 * Asks the hosting provider to deploy when the repository has moved on.
 *
 * Railway learns about pushes through its GitHub App, which a public-repo connection does not
 * install: the link is read-only, and a push alone changes nothing (docs/providers.md). Rather
 * than putting a hosting credential in the user's repository to let it announce itself, the
 * platform watches the branch it already has access to and asks Railway to redeploy.
 */
export async function watchDeployments(deps: DeployWatcherDeps): Promise<number> {
  const candidates = await deps.db.select().from(sandboxes).where(isNotNull(sandboxes.hostingUrl));

  let triggered = 0;

  for (const sandbox of candidates) {
    try {
      if (await syncSandbox(deps, sandbox)) triggered += 1;
    } catch (error) {
      // One sandbox's provider trouble must not stop the others.
      deps.log.warn({ err: error, sandboxId: sandbox.id }, 'could not sync deployments');
    }
  }

  return triggered;
}

interface CheckRun {
  status: string;
  conclusion: string | null;
  html_url: string | null;
}

/** Reads the checks GitHub ran on a commit and reduces them to one verdict. */
async function refreshCheck(
  deps: DeployWatcherDeps,
  sandbox: typeof sandboxes.$inferSelect,
  repo: string,
  commit: string,
): Promise<void> {
  const runs = await callProvider(
    deps,
    { userId: sandbox.userId, provider: 'github' },
    async (token) => {
      const { body } = await githubRequest<{ check_runs: CheckRun[] }>(
        token,
        { path: `/repos/${repo}/commits/${commit}/check-runs` },
        deps.fetchImpl,
      );
      return body?.check_runs ?? [];
    },
  );

  if (runs.length === 0) return;

  const failing = runs.find(
    (run) =>
      run.status === 'completed' &&
      run.conclusion !== null &&
      run.conclusion !== 'success' &&
      run.conclusion !== 'skipped',
  );
  const running = runs.find((run) => run.status !== 'completed');
  const state = failing ? 'failing' : running ? 'running' : 'passing';

  if (sandbox.checkCommit === commit && sandbox.checkState === state) return;

  await deps.db
    .update(sandboxes)
    .set({
      checkState: state,
      checkCommit: commit,
      checkUrl: (failing ?? running ?? runs[0])?.html_url ?? null,
      updatedAt: new Date(),
    })
    .where(eq(sandboxes.id, sandbox.id));
}

async function syncSandbox(
  deps: DeployWatcherDeps,
  sandbox: typeof sandboxes.$inferSelect,
): Promise<boolean> {
  const repo = await findResource(deps.db, sandbox.id, 'github_repo');
  const service = await findResource(deps.db, sandbox.id, 'railway_service');
  const project = await findResource(deps.db, sandbox.id, 'railway_project');
  const environmentId = project?.metadata?.environmentId;
  if (!repo || !service || !project || typeof environmentId !== 'string') return false;

  const head = await callProvider(
    deps,
    { userId: sandbox.userId, provider: 'github' },
    async (token) => {
      const branch = String(repo.metadata?.defaultBranch ?? 'main');
      const { body } = await githubRequest<{ sha: string }>(
        token,
        { path: `/repos/${repo.externalId}/commits/${branch}` },
        deps.fetchImpl,
      );
      return body?.sha ?? null;
    },
  );
  if (!head) return false;

  // The repository's own verdict arrives minutes before hosting finishes, so it is worth showing.
  await refreshCheck(deps, sandbox, repo.externalId, head);

  const [latest] = await deps.db
    .select()
    .from(deployEvents)
    .where(eq(deployEvents.sandboxId, sandbox.id))
    .orderBy(desc(deployEvents.createdAt))
    .limit(1);

  if (latest?.commitSha === head) return false;

  // Deploying the commit by name, not just redeploying: a redeploy rebuilds whatever the
  // service already had, which is not what "the repository moved on" means.
  await callProvider(deps, { userId: sandbox.userId, provider: 'railway' }, (token) =>
    railwayQuery(
      token,
      `mutation($s:String!,$e:String!,$c:String){
         serviceInstanceDeployV2(serviceId:$s, environmentId:$e, commitSha:$c)
       }`,
      { s: service.externalId, e: environmentId, c: head },
      deps.fetchImpl,
    ),
  );

  await deps.db.insert(deployEvents).values({
    sandboxId: sandbox.id,
    status: 'deploy_requested',
    commitSha: head,
    message: 'requested because the repository moved on',
  });

  deps.log.info({ sandboxId: sandbox.id, commit: head }, 'asked hosting to deploy a new commit');
  return true;
}
