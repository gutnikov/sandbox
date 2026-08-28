import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Config } from './config.js';
import { createDatabase, type Database } from './db/client.js';
import { createLogger, type Logger } from './lib/logger.js';
import { healthRoutes } from './routes/health.js';

export interface AppEnv {
  Variables: {
    db: Database;
    log: Logger;
  };
}

export interface AppDeps {
  config: Config;
  db?: Database;
  logger?: Logger;
}

export function buildServer({ config, db, logger }: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const database = db ?? createDatabase(config.DATABASE_URL);
  const log = logger ?? createLogger(config.isProduction ? 'info' : 'debug');

  app.use('*', async (c, next) => {
    c.set('db', database);
    c.set('log', log);
    await next();
  });

  app.onError((error, c) => {
    log.error({ err: error, path: c.req.path }, 'unhandled request error');
    return c.json({ error: 'internal_error' }, 500);
  });

  app.route('/api/health', healthRoutes());
  app.notFound((c) =>
    c.req.path.startsWith('/api/') ? c.json({ error: 'not_found' }, 404) : c.notFound(),
  );

  if (config.isProduction) {
    // serveStatic resolves `root` against the process cwd, so make the configured path relative to it.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const dist = path.resolve(here, config.WEB_DIST);
    const root = path.relative(process.cwd(), dist) || '.';

    app.use('/assets/*', serveStatic({ root }));
    app.use('/favicon.ico', serveStatic({ root }));
    // The SPA owns client-side routing: anything that is not an API route falls back to index.html.
    app.get('*', serveStatic({ root, path: 'index.html' }));
  }

  return app;
}
