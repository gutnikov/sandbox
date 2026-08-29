import { serve } from '@hono/node-server';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createLogger } from './lib/logger.js';
import { createServices } from './services.js';
import { createRunner } from './provisioning/runner.js';
import { createGithubRepoStep } from './provisioning/github-repo.js';
import { createRailwayServiceStep } from './provisioning/railway-service.js';
import { createRailwayVariablesStep } from './provisioning/railway-variables.js';
import { createFirstDeployStep } from './provisioning/railway-deploy.js';
import { watchDeployments } from './provisioning/deploy-watcher.js';
import { createSupabaseProjectStep } from './provisioning/supabase-project.js';
import { createSupabaseBucketStep } from './provisioning/supabase-bucket.js';
import {
  createCloudflareDnsStep,
  createDomainVerifyStep,
} from './provisioning/cloudflare-domain.js';

const config = loadConfig();
const log = createLogger(config.isProduction ? 'info' : 'debug');
const services = createServices(config, { log });
const app = buildServer({ config, services });

const runner = createRunner({
  db: services.db,
  log,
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
runner.start();

// Railway is not told about pushes, so the platform watches the branch and asks.
const deployWatch = setInterval(() => {
  void watchDeployments({ ...services, log }).catch((error: unknown) =>
    log.error({ err: error }, 'deploy watch failed'),
  );
}, 60_000);
deployWatch.unref();

serve({ fetch: app.fetch, port: config.PORT, hostname: config.HOST }, (info) => {
  log.info({ port: info.port, host: config.HOST }, 'api listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void runner.stop().then(() => process.exit(0));
  });
}
