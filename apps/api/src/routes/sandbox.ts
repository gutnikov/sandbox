import { Hono } from 'hono';
import { ProviderId, StepId, TargetChoice } from '@zerotomvp/contract';
import type { AppEnv } from '../server.js';
import type { Services } from '../services.js';
import { buildSandboxView, findSandboxForUser } from '../domain/sandboxes.js';
import { retryStep } from '../provisioning/steps.js';
import { saveSelection } from '../provisioning/selections.js';
import { listRailwayWorkspaces } from '../provisioning/railway-service.js';
import { listSupabaseOrganizations } from '../provisioning/supabase-project.js';
import { listCloudflareZones } from '../provisioning/cloudflare-domain.js';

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

  /** What the user picks between before a provider step can run. */
  routes.get('/targets/:provider', async (c) => {
    const viewer = c.var.viewer;
    if (!viewer) return c.json({ error: 'unauthenticated' }, 401);

    const parsed = ProviderId.safeParse(c.req.param('provider'));
    if (!parsed.success) return c.json({ error: 'unknown_provider' }, 404);

    switch (parsed.data) {
      case 'railway':
        return c.json({ choices: await listRailwayWorkspaces(services, viewer.userId) });
      case 'supabase':
        return c.json({ choices: await listSupabaseOrganizations(services, viewer.userId) });
      case 'cloudflare':
        return c.json({ choices: await listCloudflareZones(services, viewer.userId) });
      default:
        // GitHub has nothing to choose: the repository goes into the account that signed in.
        return c.json({ error: 'no_targets' }, 501);
    }
  });

  routes.post('/targets/:provider', async (c) => {
    const viewer = c.var.viewer;
    if (!viewer) return c.json({ error: 'unauthenticated' }, 401);

    const provider = ProviderId.safeParse(c.req.param('provider'));
    const choice = TargetChoice.safeParse(await c.req.json());
    if (!provider.success) return c.json({ error: 'unknown_provider' }, 404);
    if (!choice.success) return c.json({ error: 'invalid_choice' }, 400);

    const sandbox = await findSandboxForUser(db, viewer.userId);
    if (!sandbox) return c.json({ error: 'no_sandbox' }, 404);

    await saveSelection(db, sandbox.id, provider.data, choice.data);
    // The step that was waiting for this decision can run now.
    for (const step of ['railway_service', 'supabase_project', 'cloudflare_dns'] as const) {
      await retryStep({ db }, { sandboxId: sandbox.id, step });
    }

    return c.json(await buildSandboxView(services, sandbox));
  });

  return routes;
}
