import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { SessionView } from '@zerotomvp/contract';
import type { AppEnv } from '../server.js';
import type { Services } from '../services.js';
import { sandboxes } from '../db/schema.js';

export function sessionRoutes({ db }: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/', async (c) => {
    const viewer = c.var.viewer;
    if (!viewer) {
      return c.json({ viewer: null, sandboxId: null } satisfies SessionView);
    }

    const [sandbox] = await db
      .select({ id: sandboxes.id })
      .from(sandboxes)
      .where(eq(sandboxes.userId, viewer.userId));

    return c.json({
      viewer: {
        id: viewer.userId,
        githubLogin: viewer.githubLogin,
        avatarUrl: viewer.avatarUrl,
      },
      sandboxId: sandbox?.id ?? null,
    } satisfies SessionView);
  });

  return routes;
}
