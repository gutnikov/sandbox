import { eq } from 'drizzle-orm';
import type { TargetChoice } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { sandboxes } from '../db/schema.js';
import { callProvider, type CredentialDeps } from '../oauth/credentials.js';
import { ChoiceRequiredError, UserActionRequiredError } from './errors.js';
import { findResource, reconcileOrCreate, updateResource } from './idempotency.js';
import { railwayQuery } from './railway-api.js';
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
          // Created without a source and pointed at the repository separately below. Passing the
          // repo here would fold an operation that can be refused - Railway answers 400 for a
          // repository it cannot read - into the one call that must not be retried blindly.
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

        // Creating a second one counts against the plan's domain limit, so an address the
        // service already has is adopted instead.
        async find() {
          const found = await query<{
            domains: { serviceDomains: { id: string; domain: string }[] };
          }>(
            `query($p:String!,$e:String!,$s:String!){
               domains(projectId:$p, environmentId:$e, serviceId:$s){ serviceDomains { id domain } }
             }`,
            { p: project.resource.externalId, e: environmentId, s: service.resource.externalId },
          );
          const match = found.domains.serviceDomains[0];
          return match ? { externalId: match.domain, url: `https://${match.domain}` } : null;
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

      // The port is set rather than inferred: the public domain routes to a fixed port, and
      // Railway otherwise injects one of its own that the domain would not match.
      await query(
        `mutation($input:VariableCollectionUpsertInput!){ variableCollectionUpsert(input:$input) }`,
        {
          input: {
            projectId: project.resource.externalId,
            environmentId,
            serviceId: service.resource.externalId,
            variables: { PORT: String(targetPort) },
            skipDeploys: true,
          },
        },
      );

      // Railway reads the repository itself, but is never told when it changes: a public-repo
      // connection does not install Railway's GitHub App, so a push alone deploys nothing and
      // asking for the new commit is the platform's job (see deploy-watcher.ts). Connecting is
      // idempotent, and re-running it is how a service recovers from being pointed elsewhere.
      await query(
        `mutation($id:String!,$input:ServiceConnectInput!){ serviceConnect(id:$id, input:$input){ id } }`,
        { id: service.resource.externalId, input: { repo: repo.externalId, branch: 'main' } },
      );

      return { resourceRef: service.resource.externalId };
    });
  };
}

/**
 * The environment a sandbox deploys into, remembered once and re-read from Railway when it is
 * not. Adopting an existing project - what a rebuild does - records only what the lookup
 * returned, so every step that needs the environment has to be able to recover it rather than
 * assume the create path wrote it down.
 */
export async function environmentIdFor(
  deps: RailwayProvisioningDeps,
  args: { sandboxId: string; userId: string },
): Promise<string> {
  const project = await findResource(deps.db, args.sandboxId, 'railway_project');
  if (!project) throw new Error('hosting has not been provisioned yet');

  const recorded = project.metadata?.environmentId;
  if (typeof recorded === 'string' && recorded) return recorded;

  const environmentId = await callProvider(
    deps,
    { userId: args.userId, provider: 'railway' },
    async (token) => {
      const found = await railwayQuery<{
        project: { environments: { edges: { node: { id: string; name: string } }[] } };
      }>(
        token,
        `query($id:String!){ project(id:$id){ environments { edges { node { id name } } } } }`,
        { id: project.externalId },
        deps.fetchImpl,
      );
      const nodes = found.project.environments.edges.map((edge) => edge.node);
      return nodes.find((node) => node.name === 'production')?.id ?? nodes[0]?.id ?? null;
    },
  );

  if (!environmentId) throw new Error('the Railway project has no environment to deploy into');

  await updateResource(deps.db, args.sandboxId, 'railway_project', {
    metadata: { ...(project.metadata ?? {}), environmentId },
  });
  return environmentId;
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
