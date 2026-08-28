import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const validEnv = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
};

describe('loadConfig', () => {
  it('accepts a complete environment', () => {
    const config = loadConfig(validEnv);
    expect(config.PORT).toBe(3000);
    expect(config.isProduction).toBe(false);
  });

  it('fails fast when a secret is missing', () => {
    expect(() => loadConfig({ DATABASE_URL: validEnv.DATABASE_URL })).toThrow(
      /Invalid configuration/,
    );
  });

  it('rejects a master key that is not 32 bytes', () => {
    expect(() => loadConfig({ ...validEnv, MASTER_KEY: 'c2hvcnQ=' })).toThrow(/32 bytes/);
  });

  it('reports a provider as disabled until both halves of its client are present', () => {
    const partial = loadConfig({ ...validEnv, GITHUB_CLIENT_ID: 'abc' });
    expect(partial.isProviderEnabled('github')).toBe(false);
    expect(partial.providerCredentials('github')).toBeNull();

    const complete = loadConfig({
      ...validEnv,
      GITHUB_CLIENT_ID: 'abc',
      GITHUB_CLIENT_SECRET: 'shh',
    });
    expect(complete.isProviderEnabled('github')).toBe(true);
    expect(complete.providerCredentials('github')).toEqual({
      clientId: 'abc',
      clientSecret: 'shh',
    });
  });

  it('builds the redirect URI registered with each provider', () => {
    const config = loadConfig({ ...validEnv, APP_URL: 'https://zerotomvp.xyz/' });
    expect(config.redirectUri('github')).toBe('https://zerotomvp.xyz/api/auth/github/callback');
    expect(config.redirectUri('cloudflare')).toBe(
      'https://zerotomvp.xyz/api/auth/cloudflare/callback',
    );
  });
});
