import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import type { Database } from '../src/db/client.js';

const config = loadConfig({
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
});

function fakeDb(execute: () => Promise<unknown>): Database {
  return { execute } as unknown as Database;
}

describe('health routes', () => {
  it('reports ok', async () => {
    const app = buildServer({ config, services: { db: fakeDb(async () => undefined) } });
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'ok' });
  });

  it('reports the database as unavailable when the query fails', async () => {
    const app = buildServer({
      config,
      services: {
        db: fakeDb(async () => {
          throw new Error('connection refused');
        }),
      },
    });
    const res = await app.request('/api/health/db');
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ status: 'unavailable' });
  });

  it('returns json 404 for unknown api routes', async () => {
    const app = buildServer({ config, services: { db: fakeDb(async () => undefined) } });
    const res = await app.request('/api/nope');
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'not_found' });
  });

  it('logs and hides unexpected errors', async () => {
    const error = vi.fn();
    const app = buildServer({
      config,
      services: {
        db: fakeDb(async () => undefined),
        log: { error, info: vi.fn(), debug: vi.fn() } as never,
      },
    });
    app.get('/api/boom', () => {
      throw new Error('kaboom');
    });
    const res = await app.request('/api/boom');
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'internal_error' });
    expect(error).toHaveBeenCalled();
  });
});
