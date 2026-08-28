import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { getCookie } from 'hono/cookie';
import type { Config } from './config.js';
import type { Database } from './db/client.js';
import type { Logger } from './lib/logger.js';
import { createServices, type Services } from './services.js';
import { resolveSession, SESSION_COOKIE, type Viewer } from './auth/sessions.js';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './routes/auth.js';
import { sessionRoutes } from './routes/session.js';
import { connectionRoutes } from './routes/connections.js';
import { sandboxRoutes } from './routes/sandbox.js';

export interface AppEnv {
  Variables: {
    db: Database;
    log: Logger;
    /** Null for anonymous visitors; every authenticated route reads it from here. */
    viewer: Viewer | null;
  };
}

export interface AppDeps {
  config: Config;
  services?: Partial<Services>;
}

export function buildServer({ config, services: overrides = {} }: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const services = createServices(config, overrides);

  app.use('*', async (c, next) => {
    c.set('db', services.db);
    c.set('log', services.log);
    c.set('viewer', await resolveSession(services, getCookie(c, SESSION_COOKIE)));
    await next();
  });

  app.onError((error, c) => {
    services.log.error({ err: error, path: c.req.path }, 'unhandled request error');
    return c.json({ error: 'internal_error' }, 500);
  });

  app.route('/api/health', healthRoutes());
  app.route('/api/auth', authRoutes(services));
  app.route('/api/session', sessionRoutes(services));
  app.route('/api/connections', connectionRoutes(services));
  app.route('/api/sandbox', sandboxRoutes(services));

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
