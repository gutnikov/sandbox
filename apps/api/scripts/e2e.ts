import { eq } from 'drizzle-orm';
import type { StepView } from '@zerotomvp/contract';
import { loadConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { sandboxes, sandboxSelections, users } from '../src/db/schema.js';
import { ensureSandbox, findSandboxForUser } from '../src/domain/sandboxes.js';
import { listSteps } from '../src/provisioning/steps.js';
import { createRunner } from '../src/provisioning/runner.js';
import { createGithubRepoStep } from '../src/provisioning/github-repo.js';
import { createRailwayServiceStep } from '../src/provisioning/railway-service.js';
import { createRailwayVariablesStep } from '../src/provisioning/railway-variables.js';
import { createSupabaseProjectStep } from '../src/provisioning/supabase-project.js';
import { createSupabaseBucketStep } from '../src/provisioning/supabase-bucket.js';
import {
  createCloudflareDnsStep,
  createDomainVerifyStep,
} from '../src/provisioning/cloudflare-domain.js';
import { createFirstDeployStep } from '../src/provisioning/railway-deploy.js';

/**
 * Rebuilds a sandbox from nothing but the user's provider accounts.
 *
 * Everything the platform remembers about the sandbox is deleted first - steps, resources,
 * secrets, deploy history - keeping only the provider connections and the targets the user
 * chose. What comes back has to be found on the providers themselves, which is the strongest
 * statement the reconcile-then-create rule can make: no duplicates, no drift, no hand-holding.
 */
const login = process.argv[2] ?? 'gutnikov';
const patience = Number(process.env.E2E_MINUTES ?? 12);

const config = loadConfig();
const services = createServices(config);
const { db, log } = services;

const [user] = await db.select().from(users).where(eq(users.githubLogin, login));
if (!user) throw new Error(`no account for ${login}`);

const previous = await findSandboxForUser(db, user.id);
const selections = previous
  ? await db.select().from(sandboxSelections).where(eq(sandboxSelections.sandboxId, previous.id))
  : [];

if (previous) {
  await db.delete(sandboxes).where(eq(sandboxes.id, previous.id));
  console.log(`forgot everything about sandbox ${previous.slug}\n`);
}

const sandbox = await ensureSandbox(db, { userId: user.id, login });
for (const selection of selections) {
  await db.insert(sandboxSelections).values({
    sandboxId: sandbox.id,
    provider: selection.provider,
    targetId: selection.targetId,
    targetLabel: selection.targetLabel,
  });
}
console.log(`rebuilding ${sandbox.slug} with ${selections.length} target(s) the user had chosen\n`);

const runner = createRunner({
  db,
  log,
  sandboxId: sandbox.id,
  handlers: {
    github_repo: createGithubRepoStep({ ...services, templateRepo: config.TEMPLATE_REPO }),
    supabase_project: createSupabaseProjectStep({
      ...services,
      defaultRegion: config.SUPABASE_DEFAULT_REGION,
    }),
    supabase_bucket: createSupabaseBucketStep(services),
    railway_service: createRailwayServiceStep(services),
    railway_variables: createRailwayVariablesStep(services),
    cloudflare_dns: createCloudflareDnsStep(services),
    domain_verify: createDomainVerifyStep(services),
    first_deploy: createFirstDeployStep(services),
  },
});

const deadline = Date.now() + patience * 60_000;
const seen = new Map<string, string>();

function report(steps: StepView[]) {
  for (const step of steps) {
    if (seen.get(step.id) === step.state) continue;
    seen.set(step.id, step.state);
    const detail = step.resourceRef ? ` -> ${step.resourceRef}` : '';
    const why = step.failure?.cause ?? step.blockedReason ?? step.choicePrompt ?? '';
    console.log(
      `  ${step.state.padEnd(20)} ${step.id.padEnd(18)}${detail}${why ? `  ${why}` : ''}`,
    );
  }
}

/** Terminal for this run: a step that will not move without a person. */
const settled = (steps: StepView[]) =>
  steps.every((step) =>
    ['succeeded', 'failed', 'awaiting_choice', 'awaiting_user'].includes(step.state),
  );

while (Date.now() < deadline) {
  const worked = await runner.runOnce();
  const steps = await listSteps({ db }, sandbox.id);
  report(steps);
  if (settled(steps)) break;
  if (!worked) await new Promise((resolve) => setTimeout(resolve, 5_000));
}

const steps = await listSteps({ db }, sandbox.id);
const failed = steps.filter((step) => step.state !== 'succeeded');

console.log(`\n${steps.length - failed.length}/${steps.length} steps succeeded`);
for (const step of failed) {
  console.log(`  ${step.id}: ${step.state}${step.failure ? ` - ${step.failure.cause}` : ''}`);
  if (step.failure?.remedy) console.log(`    remedy: ${step.failure.remedy}`);
}

process.exit(failed.length === 0 ? 0 : 1);
