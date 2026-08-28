import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type { AppEnv } from '../server.js';

export function healthRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/', (c) => c.json({ status: 'ok' }));

  routes.get('/db', async (c) => {
    try {
      await c.var.db.execute(sql`select 1`);
      return c.json({ status: 'ok' });
    } catch {
      return c.json({ status: 'unavailable' }, 503);
    }
  });

  return routes;
}
