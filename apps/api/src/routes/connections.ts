import { Hono } from 'hono';
import { ProviderId, providerIds } from '@zerotomvp/contract';
import type { AppEnv } from '../server.js';
import type { Services } from '../services.js';
import { disconnect, listConnections } from '../oauth/connections.js';

export function connectionRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const { config, registry } = services;

  routes.get('/', async (c) => {
    const viewer = c.var.viewer;
    if (!viewer) return c.json({ error: 'unauthenticated' }, 401);

    return c.json({
      connections: await listConnections(services, viewer.userId),
      // What the platform will do with the access, shown before the redirect
      // (specs/provider-connections - consent preview before redirect).
      previews: Object.fromEntries(
        providerIds.map((id) => [id, registry[id].consentPreview]),
      ) as Record<ProviderId, readonly string[]>,
      available: Object.fromEntries(
        providerIds.map((id) => [id, config.isProviderEnabled(id)]),
      ) as Record<ProviderId, boolean>,
    });
  });

  routes.post('/:provider/disconnect', async (c) => {
    const viewer = c.var.viewer;
    if (!viewer) return c.json({ error: 'unauthenticated' }, 401);

    const parsed = ProviderId.safeParse(c.req.param('provider'));
    if (!parsed.success) return c.json({ error: 'unknown_provider' }, 404);

    await disconnect(services, { userId: viewer.userId, provider: parsed.data });
    return c.json({ connections: await listConnections(services, viewer.userId) });
  });

  return routes;
}
