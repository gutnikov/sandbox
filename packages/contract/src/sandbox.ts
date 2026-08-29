import { z } from 'zod';
import { ConnectionView, ProviderId } from './providers.js';

/** Provisioning steps, in dependency order. See design.md decision 3. */
export const stepIds = [
  'github_repo',
  'supabase_project',
  'supabase_bucket',
  'railway_service',
  'railway_variables',
  'cloudflare_dns',
  'domain_verify',
  'first_deploy',
] as const;
export const StepId = z.enum(stepIds);
export type StepId = z.infer<typeof StepId>;

export const stepStates = [
  'blocked',
  'pending',
  'running',
  'waiting_on_provider',
  /** Waiting for the user to choose a target - a workspace, an organization, a zone. */
  'awaiting_choice',
  /**
   * Waiting for the user to act on their provider: reconnect it, raise a limit, look at a
   * domain. The step will not retry on its own, and the failure says what to do.
   */
  'awaiting_user',
  'succeeded',
  'failed',
] as const;
export const StepState = z.enum(stepStates);
export type StepState = z.infer<typeof StepState>;

/** Who the user should look at when a step fails. See specs/project-workspace. */
export const failureBlames = ['user_provider_account', 'provider_outage', 'platform'] as const;
export const FailureBlame = z.enum(failureBlames);
export type FailureBlame = z.infer<typeof FailureBlame>;

export const StepFailure = z.object({
  blame: FailureBlame,
  /** One sentence naming the cause in plain language. */
  cause: z.string(),
  /** What the user should do next, or null when only a retry is needed. */
  remedy: z.string().nullable(),
  /** Reference the user can quote to operators, present for platform failures. */
  incidentRef: z.string().nullable(),
  retryable: z.boolean(),
  retryAfter: z.string().datetime().nullable(),
});
export type StepFailure = z.infer<typeof StepFailure>;

/** One option the user picks between before a provider step can run. */
export const TargetChoice = z.object({
  id: z.string(),
  label: z.string(),
  /** Extra context for the decision, such as a plan name. */
  detail: z.string().nullable(),
});
export type TargetChoice = z.infer<typeof TargetChoice>;

export const StepView = z.object({
  id: StepId,
  provider: ProviderId,
  state: StepState,
  /** Identifier of the resource this step created, once it exists. */
  resourceRef: z.string().nullable(),
  /** Where to open that resource in the provider's own dashboard. */
  resourceUrl: z.string().url().nullable(),
  /** Why the step cannot start yet, shown instead of silently disabling it. */
  blockedReason: z.string().nullable(),
  /** What the step is waiting for the user to choose, when it is awaiting a choice. */
  choicePrompt: z.string().nullable(),
  failure: StepFailure.nullable(),
  updatedAt: z.string().datetime(),
});
export type StepView = z.infer<typeof StepView>;

/** The repository's own verdict on the latest commit, before hosting has finished with it. */
export const CheckView = z.object({
  state: z.enum(['passing', 'failing', 'running']),
  commitSha: z.string(),
  url: z.string().url().nullable(),
});
export type CheckView = z.infer<typeof CheckView>;

export const SandboxView = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string().datetime(),
  connections: z.array(ConnectionView),
  steps: z.array(StepView),
  /** The address to show as the sandbox's own, custom domain once verified. */
  liveUrl: z.string().url().nullable(),
  /** Provider-issued temporary address, available before a domain is bound. */
  hostingUrl: z.string().url().nullable(),
  /** True only when the deployment runs, the domain verifies, and storage is wired. */
  isLive: z.boolean(),
  /** Null until the repository has reported on a commit. */
  check: CheckView.nullable(),
});
export type SandboxView = z.infer<typeof SandboxView>;

export const ViewerView = z.object({
  id: z.string(),
  githubLogin: z.string(),
  avatarUrl: z.string().url().nullable(),
});
export type ViewerView = z.infer<typeof ViewerView>;

export const SessionView = z.object({
  viewer: ViewerView.nullable(),
  sandboxId: z.string().nullable(),
});
export type SessionView = z.infer<typeof SessionView>;
