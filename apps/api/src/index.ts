import { serve } from '@hono/node-server';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createLogger } from './lib/logger.js';
import { createServices } from './services.js';
import { createRunner } from './provisioning/runner.js';
import { createGithubRepoStep } from './provisioning/github-repo.js';
import { createRailwayServiceStep } from './provisioning/railway-service.js';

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
  },
});
runner.start();

serve({ fetch: app.fetch, port: config.PORT, hostname: config.HOST }, (info) => {
  log.info({ port: info.port, host: config.HOST }, 'api listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void runner.stop().then(() => process.exit(0));
  });
}
