import { createProviderRegistry, type ProviderRegistry } from '@zerotomvp/providers';
import type { ProviderId } from '@zerotomvp/contract';
import type { Config } from './config.js';
import { createDatabase, type Database } from './db/client.js';
import { createSecretCipher, type SecretCipher } from './lib/crypto.js';
import { createLogger, type Logger } from './lib/logger.js';
import { createRateLimiter, type RateLimiter } from './lib/rate-limit.js';

/** Everything a request handler needs, built once at boot. */
export interface Services {
  config: Config;
  db: Database;
  cipher: SecretCipher;
  registry: ProviderRegistry;
  limiter: RateLimiter;
  log: Logger;
  clients(provider: ProviderId): { clientId: string; clientSecret: string; redirectUri: string };
}

export function createServices(config: Config, overrides: Partial<Services> = {}): Services {
  const db = overrides.db ?? createDatabase(config.DATABASE_URL);
  const log = overrides.log ?? createLogger(config.isProduction ? 'info' : 'debug');

  return {
    config,
    db,
    log,
    cipher: overrides.cipher ?? createSecretCipher(config.MASTER_KEY),
    registry: overrides.registry ?? createProviderRegistry(),
    limiter: overrides.limiter ?? createRateLimiter(),
    clients:
      overrides.clients ??
      ((provider) => {
        const credentials = config.providerCredentials(provider);
        if (!credentials) throw new Error(`${provider} is not configured`);
        return { ...credentials, redirectUri: config.redirectUri(provider) };
      }),
  };
}
