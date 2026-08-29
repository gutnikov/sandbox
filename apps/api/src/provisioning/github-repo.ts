import type { StepContext, StepOutcome } from './runner.js';
import type { CredentialDeps } from '../oauth/credentials.js';
import { callProvider } from '../oauth/credentials.js';
import { findResource, reconcileOrCreate } from './idempotency.js';
import { githubRequest, type GithubRepo } from './github-api.js';
import { enableActions, putSecret, putVariable } from './github-config.js';
import { generateSecret, hashSecret } from '../lib/crypto.js';
import { sandboxes } from '../db/schema.js';
import { UserActionRequiredError } from './errors.js';
import type { Database } from '../db/client.js';
import { eq } from 'drizzle-orm';

/** Marks a repository as ours, so a retry can recognize one a lost response left behind. */
export const SANDBOX_MARKER = 'Created by zerotomvp';

/** Fixed prefix, then the next free suffix: predictable and collision-safe (specs/github-sandbox-provisioning). */
export function repoNameCandidates(base = 'sandbox', limit = 20): string[] {
  return [base, ...Array.from({ length: limit - 1 }, (_, index) => `${base}-${index + 2}`)];
}

export interface GithubProvisioningDeps extends CredentialDeps {
  db: Database;
  templateRepo: string;
  /** Where the sandbox's workflow reports a published image. */
  deployWebhookUrl: string;
  /** False on a laptop: the runner cannot call back, so no deploy secret is issued. */
  webhookReachable: boolean;
  fetchImpl?: typeof globalThis.fetch;
}

export function createGithubRepoStep(deps: GithubProvisioningDeps) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  return async function provisionRepository(context: StepContext): Promise<StepOutcome> {
    // What we already recorded is the cheapest and most reliable answer: no token, no call,
    // no chance of creating a second repository.
    const recorded = await findResource(deps.db, context.sandboxId, 'github_repo');
    if (recorded) {
      // Configuration is re-applied on every run: later steps produce values the workflow needs,
      // and writing them again is cheap next to a sandbox that silently never deploys.
      await callProvider(deps, { userId: context.userId, provider: 'github' }, (accessToken) =>
        configureRepository(accessToken, recorded.externalId, context.sandboxId),
      );
      return { resourceRef: recorded.externalId };
    }

    const [templateOwner, templateName] = deps.templateRepo.split('/');
    if (!templateOwner || !templateName) {
      throw new Error(`TEMPLATE_REPO must be owner/name, got ${deps.templateRepo}`);
    }

    const result = await callProvider(
      deps,
      { userId: context.userId, provider: 'github' },
      async (accessToken) => {
        const owner = await login(accessToken);

        return reconcileOrCreate({
          db: deps.db,
          sandboxId: context.sandboxId,
          kind: 'github_repo',

          // Recovers from a create call that succeeded while its response was lost.
          async find() {
            for (const name of repoNameCandidates()) {
              const existing = await getRepo(accessToken, owner, name);
              if (!existing) return null;
              if (existing.description?.includes(SANDBOX_MARKER)) return describe(existing);
            }
            return null;
          },

          async create() {
            for (const name of repoNameCandidates()) {
              const created = await generateFromTemplate(accessToken, {
                templateOwner,
                templateName,
                owner,
                name,
              });
              if (created) return describe(created);
            }
            throw new UserActionRequiredError(
              'Every candidate repository name is already taken in your GitHub account.',
              'Rename or remove one of your `sandbox` repositories, then retry.',
            );
          },
        });
      },
    );

    await callProvider(deps, { userId: context.userId, provider: 'github' }, (accessToken) =>
      configureRepository(accessToken, result.resource.externalId, context.sandboxId),
    );

    return { resourceRef: result.resource.externalId };
  };

  /** Everything the repository needs to build and report back, applied idempotently. */
  async function configureRepository(
    accessToken: string,
    fullName: string,
    sandboxId: string,
  ): Promise<void> {
    const [owner, repo] = fullName.split('/');
    if (!owner || !repo) throw new Error(`unexpected repository name ${fullName}`);
    const target = { accessToken, owner, repo, fetchImpl };

    await enableActions(target);

    if (!deps.webhookReachable) return;

    // The secret is minted once and only ever stored as a hash: if it is lost, it is reissued.
    const [sandbox] = await deps.db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId));
    if (!sandbox) throw new Error('sandbox disappeared while configuring the repository');

    if (!sandbox.deploySecretHash) {
      const secret = generateSecret();
      await deps.db
        .update(sandboxes)
        .set({ deploySecretHash: hashSecret(secret), updatedAt: new Date() })
        .where(eq(sandboxes.id, sandboxId));
      await putSecret(target, 'ZEROTOMVP_DEPLOY_SECRET', secret);
    }

    await putVariable(target, 'ZEROTOMVP_DEPLOY_URL', deps.deployWebhookUrl);
  }

  async function login(accessToken: string): Promise<string> {
    const { body } = await githubRequest<{ login: string }>(
      accessToken,
      { path: '/user' },
      fetchImpl,
    );
    if (!body?.login) throw new Error('GitHub did not report the authenticated login');
    return body.login;
  }

  async function getRepo(
    accessToken: string,
    owner: string,
    name: string,
  ): Promise<GithubRepo | null> {
    const { status, body } = await githubRequest<GithubRepo>(
      accessToken,
      { path: `/repos/${owner}/${name}`, expect: [404] },
      fetchImpl,
    );
    return status === 404 ? null : body;
  }

  /** Returns null when the name is taken, so the caller can try the next candidate. */
  async function generateFromTemplate(
    accessToken: string,
    args: { templateOwner: string; templateName: string; owner: string; name: string },
  ): Promise<GithubRepo | null> {
    const { status, body } = await githubRequest<GithubRepo>(
      accessToken,
      {
        method: 'POST',
        path: `/repos/${args.templateOwner}/${args.templateName}/generate`,
        body: {
          owner: args.owner,
          name: args.name,
          description: `${SANDBOX_MARKER}.`,
          private: true,
          include_all_branches: false,
        },
        expect: [422],
      },
      fetchImpl,
    );

    if (status === 422) return null;
    if (!body) throw new Error('GitHub accepted the request but returned no repository');
    return body;
  }
}

function describe(repo: GithubRepo) {
  return {
    externalId: repo.full_name,
    url: repo.html_url,
    metadata: {
      repoId: repo.id,
      name: repo.name,
      defaultBranch: repo.default_branch,
      private: repo.private,
    },
  };
}
