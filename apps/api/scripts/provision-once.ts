import { eq } from 'drizzle-orm';
import { loadConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { users } from '../src/db/schema.js';
import { ensureSandbox } from '../src/domain/sandboxes.js';
import { listSteps } from '../src/provisioning/steps.js';
import { createRunner } from '../src/provisioning/runner.js';
import { createGithubRepoStep } from '../src/provisioning/github-repo.js';
import { createRailwayServiceStep } from '../src/provisioning/railway-service.js';
import { createRailwayVariablesStep } from '../src/provisioning/railway-variables.js';
import { createFirstDeployStep } from '../src/provisioning/railway-deploy.js';
import { createSupabaseProjectStep } from '../src/provisioning/supabase-project.js';
import { createSupabaseBucketStep } from '../src/provisioning/supabase-bucket.js';
import {
  createCloudflareDnsStep,
  createDomainVerifyStep,
} from '../src/provisioning/cloudflare-domain.js';

/** Drives one sandbox's provisioning to a standstill and prints what happened. */
const login = process.argv[2];
if (!login) throw new Error('usage: provision-once <github login>');

const config = loadConfig();
const services = createServices(config);

const [user] = await services.db.select().from(users).where(eq(users.githubLogin, login));
if (!user) throw new Error(`no account for ${login}`);

const sandbox = await ensureSandbox(services.db, { userId: user.id, login });
console.log(`sandbox ${sandbox.slug} (${sandbox.id})\n`);

const runner = createRunner({
  db: services.db,
  log: services.log,
  sandboxId: sandbox.id,
  handlers: {
    github_repo: createGithubRepoStep({
      ...services,
      templateRepo: config.TEMPLATE_REPO,
    }),
    railway_service: createRailwayServiceStep(services),
    railway_variables: createRailwayVariablesStep(services),
    supabase_project: createSupabaseProjectStep({
      ...services,
      defaultRegion: config.SUPABASE_DEFAULT_REGION,
    }),
    supabase_bucket: createSupabaseBucketStep(services),
    cloudflare_dns: createCloudflareDnsStep(services),
    domain_verify: createDomainVerifyStep(services),
    first_deploy: createFirstDeployStep(services),
  },
});

for (let i = 0; i < 10; i += 1) {
  if (!(await runner.runOnce())) break;
}

for (const step of await listSteps({ db: services.db }, sandbox.id)) {
  const detail = step.resourceRef ? `  -> ${step.resourceRef}` : '';
  const failure = step.failure ? `  ! ${step.failure.blame}: ${step.failure.cause}` : '';
  const blocked = step.blockedReason ? `  (${step.blockedReason})` : '';
  console.log(`  ${step.state.padEnd(22)} ${step.id.padEnd(18)}${detail}${failure}${blocked}`);
}

process.exit(0);
