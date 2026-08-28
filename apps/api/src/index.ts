import { serve } from '@hono/node-server';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createLogger } from './lib/logger.js';

const config = loadConfig();
const log = createLogger(config.isProduction ? 'info' : 'debug');
const app = buildServer({ config, services: { log } });

serve({ fetch: app.fetch, port: config.PORT, hostname: config.HOST }, (info) => {
  log.info({ port: info.port, host: config.HOST }, 'api listening');
});
