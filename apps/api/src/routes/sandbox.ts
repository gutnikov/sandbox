import { Hono } from 'hono';
import { StepId } from '@zerotomvp/contract';
import type { AppEnv } from '../server.js';
import type { Services } from '../services.js';
import { buildSandboxView, findSandboxForUser } from '../domain/sandboxes.js';
import { retryStep } from '../provisioning/steps.js';

export function sandboxRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const { db } = services;

  routes.get('/', async (c) => {
    const viewer = c.var.viewer;
    if (!viewer) return c.json({ error: 'unauthenticated' }, 401);

    const sandbox = await findSandboxForUser(db, viewer.userId);
    if (!sandbox) return c.json({ error: 'no_sandbox' }, 404);

    return c.json(await buildSandboxView(services, sandbox));
  });

  routes.post('/steps/:step/retry', async (c) => {
    const viewer = c.var.viewer;
    if (!viewer) return c.json({ error: 'unauthenticated' }, 401);

    const parsed = StepId.safeParse(c.req.param('step'));
    if (!parsed.success) return c.json({ error: 'unknown_step' }, 404);

    const sandbox = await findSandboxForUser(db, viewer.userId);
    if (!sandbox) return c.json({ error: 'no_sandbox' }, 404);

    // Retrying a step that is not failed is a no-op rather than an error: the user may have
    // clicked twice, or the runner may have picked it up already.
    await retryStep({ db }, { sandboxId: sandbox.id, step: parsed.data });
    return c.json(await buildSandboxView(services, sandbox));
  });

  return routes;
}
