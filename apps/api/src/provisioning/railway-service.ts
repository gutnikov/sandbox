import { eq } from 'drizzle-orm';
import type { TargetChoice } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { sandboxes } from '../db/schema.js';
import { callProvider, type CredentialDeps } from '../oauth/credentials.js';
import { ChoiceRequiredError, UserActionRequiredError } from './errors.js';
import { findResource, reconcileOrCreate } from './idempotency.js';
import { railwayQuery } from './railway-api.js';
import { githubRequest } from './github-api.js';
import { putSecret, putVariable } from './github-config.js';
import type { StepContext, StepOutcome } from './runner.js';
import { findSelection } from './selections.js';

export interface RailwayProvisioningDeps extends CredentialDeps {
  db: Database;
  /** Port the sandbox image listens on; Railway routes the public domain to it. */
  targetPort?: number;
  fetchImpl?: typeof globalThis.fetch;
}

interface Workspace {
  id: string;
  name: string;
  plan: string | null;
}

/** Offered to the user before anything is created, because Railway bills the workspace. */
export async function listRailwayWorkspaces(
  deps: RailwayProvisioningDeps,
  userId: string,
): Promise<TargetChoice[]> {
  const workspaces = await callProvider(deps, { userId, provider: 'railway' }, (token) =>
    railwayQuery<{ me: { workspaces: Workspace[] } }>(
      token,
      '{ me { workspaces { id name plan } } }',
      {},
      deps.fetchImpl,
    ),
  );

  return workspaces.me.workspaces.map((workspace) => ({
    id: workspace.id,
    label: workspace.name,
    detail: workspace.plan ? `${workspace.plan} plan - Railway bills this workspace` : null,
  }));
}

export function createRailwayServiceStep(deps: RailwayProvisioningDeps) {
  const fetchImpl = deps.fetchImpl;
  const targetPort = deps.targetPort ?? 3000;

  return async function provisionHosting(context: StepContext): Promise<StepOutcome> {
    const repo = await findResource(deps.db, context.sandboxId, 'github_repo');
    if (!repo) throw new Error('the repository must exist before hosting is provisioned');

    const selection = await findSelection(deps.db, context.sandboxId, 'railway');
    if (!selection) {
      const choices = await listRailwayWorkspaces(deps, context.userId);
      if (choices.length === 0) {
        throw new UserActionRequiredError(
          'This Railway account has no workspace zerotomvp can deploy into.',
          'Create a workspace on Railway, then retry.',
        );
      }
      throw new ChoiceRequiredError(
        'Choose the Railway workspace that will run this sandbox. Railway bills that workspace directly.',
      );
    }

    return callProvider(deps, { userId: context.userId, provider: 'railway' }, async (token) => {
      const query = <T>(document: string, variables: Record<string, unknown> = {}) =>
        railwayQuery<T>(token, document, variables, fetchImpl);

      const project = await reconcileOrCreate({
        db: deps.db,
        sandboxId: context.sandboxId,
        kind: 'railway_project',

        async find() {
          const found = await query<{
            workspace: { projects: { edges: { node: { id: string; name: string } }[] } };
          }>(
            `query($id:String!){ workspace(workspaceId:$id){ projects { edges { node { id name } } } } }`,
            { id: selection.targetId },
          );
          const match = found.workspace.projects.edges.find(
            (edge) => edge.node.name === context.slug,
          );
          return match ? { externalId: match.node.id, metadata: { name: match.node.name } } : null;
        },

        async create() {
          const created = await query<{
            projectCreate: {
              id: string;
              name: string;
              environments: { edges: { node: { id: string; name: string } }[] };
            };
          }>(
            `mutation($input:ProjectCreateInput!){
               projectCreate(input:$input){
                 id name environments { edges { node { id name } } }
               }
             }`,
            {
              input: {
                name: context.slug,
                workspaceId: selection.targetId,
                defaultEnvironmentName: 'production',
                description: 'Created by zerotomvp',
              },
            },
          );
          return {
            externalId: created.projectCreate.id,
            url: `https://railway.com/project/${created.projectCreate.id}`,
            metadata: {
              name: created.projectCreate.name,
              environmentId: created.projectCreate.environments.edges[0]?.node.id ?? null,
            },
          };
        },
      });

      const environmentId = await resolveEnvironment(query, project.resource, deps.db, context);

      const service = await reconcileOrCreate({
        db: deps.db,
        sandboxId: context.sandboxId,
        kind: 'railway_service',

        async find() {
          const found = await query<{
            workspace: {
              projects: {
                edges: {
                  node: {
                    id: string;
                    services: { edges: { node: { id: string; name: string } }[] };
                  };
                }[];
              };
            };
          }>(
            `query($id:String!){ workspace(workspaceId:$id){ projects { edges { node { id services { edges { node { id name } } } } } } } }`,
            { id: selection.targetId },
          );
          const projectNode = found.workspace.projects.edges.find(
            (edge) => edge.node.id === project.resource.externalId,
          );
          const match = projectNode?.node.services.edges[0];
          return match ? { externalId: match.node.id, metadata: { name: match.node.name } } : null;
        },

        async create() {
          // Deliberately sourceless: Railway rejects private registry credentials below its Pro
          // plan, so the repository's workflow uploads the build instead of Railway pulling it.
          const created = await query<{ serviceCreate: { id: string; name: string } }>(
            `mutation($input:ServiceCreateInput!){ serviceCreate(input:$input){ id name } }`,
            {
              input: {
                projectId: project.resource.externalId,
                environmentId,
                name: context.slug,
              },
            },
          );
          return {
            externalId: created.serviceCreate.id,
            url: `https://railway.com/project/${project.resource.externalId}/service/${created.serviceCreate.id}`,
            metadata: { name: created.serviceCreate.name },
          };
        },
      });

      // A public address exists from the start, so the sandbox is openable before a domain is bound.
      const domain = await reconcileOrCreate({
        db: deps.db,
        sandboxId: context.sandboxId,
        kind: 'railway_domain',
        async find() {
          return null;
        },
        async create() {
          const created = await query<{ serviceDomainCreate: { domain: string } }>(
            `mutation($input:ServiceDomainCreateInput!){ serviceDomainCreate(input:$input){ domain } }`,
            {
              input: {
                serviceId: service.resource.externalId,
                environmentId,
                targetPort,
              },
            },
          );
          return {
            externalId: created.serviceDomainCreate.domain,
            url: `https://${created.serviceDomainCreate.domain}`,
          };
        },
      });

      await deps.db
        .update(sandboxes)
        .set({ hostingUrl: `https://${domain.resource.externalId}`, updatedAt: new Date() })
        .where(eq(sandboxes.id, context.sandboxId));

      await grantRepositoryDeployAccess({
        query,
        userId: context.userId,
        repo: repo.externalId,
        projectId: project.resource.externalId,
        environmentId,
        serviceName: String(service.resource.metadata?.name ?? context.slug),
      });

      return { resourceRef: service.resource.externalId };
    });
  };

  /**
   * Lets the repository deploy itself with a token scoped to this project alone. Whether the
   * secret already exists is asked of GitHub rather than tracked here: if the user removed it,
   * the answer is to issue a new one.
   */
  async function grantRepositoryDeployAccess(args: {
    query: <T>(document: string, variables?: Record<string, unknown>) => Promise<T>;
    userId: string;
    repo: string;
    projectId: string;
    environmentId: string;
    serviceName: string;
  }): Promise<void> {
    const [owner, name] = args.repo.split('/');
    if (!owner || !name) throw new Error(`unexpected repository name ${args.repo}`);

    await callProvider(deps, { userId: args.userId, provider: 'github' }, async (accessToken) => {
      const target = { accessToken, owner, repo: name, fetchImpl };

      const existing = await githubRequest(
        accessToken,
        { path: `/repos/${owner}/${name}/actions/secrets/RAILWAY_TOKEN`, expect: [404] },
        fetchImpl,
      );

      if (existing.status === 404) {
        const created = await args.query<{ projectTokenCreate: string }>(
          `mutation($input:ProjectTokenCreateInput!){ projectTokenCreate(input:$input) }`,
          {
            input: {
              projectId: args.projectId,
              environmentId: args.environmentId,
              name: `zerotomvp ${name}`,
            },
          },
        );
        await putSecret(target, 'RAILWAY_TOKEN', created.projectTokenCreate);
      }

      await putVariable(target, 'RAILWAY_SERVICE', args.serviceName);
      await putVariable(target, 'RAILWAY_ENVIRONMENT', 'production');
    });
  }
}

/** The environment is created with the project; a retry reads it back rather than guessing. */
async function resolveEnvironment(
  query: <T>(document: string, variables?: Record<string, unknown>) => Promise<T>,
  project: { externalId: string; metadata?: Record<string, unknown> },
  db: Database,
  context: StepContext,
): Promise<string> {
  const recorded = project.metadata?.environmentId;
  if (typeof recorded === 'string' && recorded) return recorded;

  const found = await query<{
    workspace: {
      projects: {
        edges: {
          node: { id: string; environments: { edges: { node: { id: string; name: string } }[] } };
        }[];
      };
    };
  }>(
    `query($id:String!){ workspace(workspaceId:$id){ projects { edges { node { id environments { edges { node { id name } } } } } } } }`,
    { id: (await findSelection(db, context.sandboxId, 'railway'))!.targetId },
  );

  const node = found.workspace.projects.edges.find(
    (edge) => edge.node.id === project.externalId,
  )?.node;
  const environment =
    node?.environments.edges.find((edge) => edge.node.name === 'production')?.node.id ??
    node?.environments.edges[0]?.node.id;

  if (!environment) throw new Error('Railway project has no environment to deploy into');
  return environment;
}
