import { stepIds, type ProviderId, type StepId } from '@zerotomvp/contract';

export interface StepDefinition {
  provider: ProviderId;
  /** Steps that must have succeeded before this one may be claimed. */
  dependsOn: readonly StepId[];
  /** Shown instead of silently disabling the step (specs/project-workspace). */
  blockedReason: string;
}

/**
 * The dependency graph is the only place step order is expressed. A step is blocked because a
 * real resource does not exist yet, never because of UI convenience: storage may be created
 * before hosting, only handing its credentials over has to wait.
 */
export const stepGraph: Record<StepId, StepDefinition> = {
  github_repo: {
    provider: 'github',
    dependsOn: [],
    blockedReason: 'Connect GitHub to create the sandbox repository.',
  },
  supabase_project: {
    provider: 'supabase',
    dependsOn: [],
    blockedReason: 'Connect Supabase to create the storage project.',
  },
  supabase_bucket: {
    provider: 'supabase',
    dependsOn: ['supabase_project'],
    blockedReason: 'The Supabase project has to exist before its bucket can be created.',
  },
  railway_service: {
    provider: 'railway',
    dependsOn: ['github_repo'],
    blockedReason: 'The repository has to exist first: hosting runs the image it builds.',
  },
  railway_variables: {
    provider: 'railway',
    dependsOn: ['railway_service'],
    blockedReason: 'The hosting service has to exist before its variables can be set.',
  },
  cloudflare_dns: {
    provider: 'cloudflare',
    dependsOn: ['railway_service'],
    blockedReason: 'Hosting has to exist first: the domain points at it.',
  },
  domain_verify: {
    provider: 'cloudflare',
    dependsOn: ['cloudflare_dns'],
    blockedReason: 'The DNS record has to exist before the domain can be verified.',
  },
  first_deploy: {
    provider: 'github',
    dependsOn: ['railway_service'],
    blockedReason: 'Hosting has to exist before anything can be deployed to it.',
  },
};

export const orderedSteps: readonly StepId[] = stepIds;

/** Steps that cannot start until this one succeeds - used to explain what a failure holds up. */
export function dependentsOf(step: StepId): StepId[] {
  return orderedSteps.filter((id) => stepGraph[id].dependsOn.includes(step));
}
