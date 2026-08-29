import { and, eq } from 'drizzle-orm';
import type { ProviderId } from '@zerotomvp/contract';
import { ProviderHttpError, type ProviderRegistry, type TokenSet } from '@zerotomvp/providers';
import type { Database } from '../db/client.js';
import { providerConnections } from '../db/schema.js';
import type { SecretCipher } from '../lib/crypto.js';
import type { RateLimiter } from '../lib/rate-limit.js';
import { markNeedsReconnect } from './connections.js';
import type { ConnectionDeps } from './connections.js';

/** Refresh a little early so a call does not race the expiry it just checked. */
const REFRESH_SKEW_MS = 60_000;

export interface CredentialDeps extends ConnectionDeps {
  db: Database;
  cipher: SecretCipher;
  registry: ProviderRegistry;
  limiter: RateLimiter;
  clients: (provider: ProviderId) => {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  };
  now?: () => Date;
}

export class ConnectionUnavailableError extends Error {
  constructor(
    readonly provider: ProviderId,
    readonly reason: 'not_connected' | 'needs_reconnect',
    message: string,
  ) {
    super(message);
    this.name = 'ConnectionUnavailableError';
  }
}

async function loadTokens(
  deps: CredentialDeps,
  args: { userId: string; provider: ProviderId },
): Promise<{ id: string; tokens: TokenSet }> {
  const [row] = await deps.db
    .select()
    .from(providerConnections)
    .where(
      and(
        eq(providerConnections.userId, args.userId),
        eq(providerConnections.provider, args.provider),
      ),
    );

  if (!row || !row.accessTokenCt || !row.dataKeyCt) {
    throw new ConnectionUnavailableError(
      args.provider,
      'not_connected',
      `${args.provider} is not connected`,
    );
  }
  if (row.state === 'needs_reconnect') {
    throw new ConnectionUnavailableError(
      args.provider,
      'needs_reconnect',
      row.message ?? `${args.provider} needs to be reconnected`,
    );
  }

  try {
    const dataKey = deps.cipher.unwrapDataKey(row.dataKeyCt);
    return {
      id: row.id,
      tokens: {
        accessToken: deps.cipher.open(dataKey, row.accessTokenCt),
        refreshToken: row.refreshTokenCt ? deps.cipher.open(dataKey, row.refreshTokenCt) : null,
        expiresAt: row.accessTokenExpiresAt,
        grantedScopes: row.grantedScopes,
      },
    };
  } catch {
    // The master key no longer opens this credential - rotated, restored from a different
    // environment, or lost. It can never be read again, so say so plainly instead of throwing
    // a crypto error from the middle of a provisioning step.
    const message = `zerotomvp can no longer read its stored access to ${args.provider}. Reconnect it to continue.`;
    await markNeedsReconnect(deps, { userId: args.userId, provider: args.provider, message });
    throw new ConnectionUnavailableError(args.provider, 'needs_reconnect', message);
  }
}

async function storeRefreshed(
  deps: CredentialDeps,
  args: { connectionId: string; tokens: TokenSet; previous: TokenSet },
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const { dataKey, wrappedKey } = deps.cipher.createDataKey();
  await deps.db
    .update(providerConnections)
    .set({
      accessTokenCt: deps.cipher.seal(dataKey, args.tokens.accessToken),
      // Providers that rotate refresh tokens send a new one; those that do not keep the old.
      refreshTokenCt: deps.cipher.seal(
        dataKey,
        args.tokens.refreshToken ?? args.previous.refreshToken ?? '',
      ),
      dataKeyCt: wrappedKey,
      accessTokenExpiresAt: args.tokens.expiresAt,
      updatedAt: now(),
    })
    .where(eq(providerConnections.id, args.connectionId));
}

/**
 * Runs a provider call with a token that is valid at the moment of the call.
 *
 * The whole refresh policy lives here rather than in each adapter: refresh when the token is
 * about to expire, refresh once and replay when the provider says 401 anyway, and when the
 * refresh itself is refused, move the connection to needs_reconnect so dependent steps pause
 * instead of retrying forever (specs/provider-connections).
 */
export async function callProvider<T>(
  deps: CredentialDeps,
  args: { userId: string; provider: ProviderId },
  run: (accessToken: string) => Promise<T>,
): Promise<T> {
  const now = deps.now ?? (() => new Date());
  const { id, tokens } = await loadTokens(deps, args);
  let current = tokens;

  const expiresSoon =
    current.expiresAt !== null && current.expiresAt.getTime() - now().getTime() < REFRESH_SKEW_MS;

  if (expiresSoon) current = await refreshOrPause(deps, args, id, current);

  await deps.limiter.acquire(args.provider, args.userId);
  try {
    return await run(current.accessToken);
  } catch (error) {
    if (!isUnauthorized(error)) throw error;
    // The provider disagreed with our expiry bookkeeping; believe the provider.
    const refreshed = await refreshOrPause(deps, args, id, current);
    await deps.limiter.acquire(args.provider, args.userId);
    return run(refreshed.accessToken);
  }
}

async function refreshOrPause(
  deps: CredentialDeps,
  args: { userId: string; provider: ProviderId },
  connectionId: string,
  current: TokenSet,
): Promise<TokenSet> {
  const adapter = deps.registry[args.provider];

  if (!current.refreshToken) {
    const message = `${args.provider} access expired and it issues no refresh token. Reconnect to continue.`;
    await markNeedsReconnect(deps, { ...args, message });
    throw new ConnectionUnavailableError(args.provider, 'needs_reconnect', message);
  }

  try {
    await deps.limiter.acquire(args.provider, args.userId);
    const refreshed = await adapter.refresh(deps.clients(args.provider), current.refreshToken);
    await storeRefreshed(deps, { connectionId, tokens: refreshed, previous: current });
    return refreshed;
  } catch {
    const message = `${args.provider} refused to renew access, usually because it was revoked there. Reconnect to continue.`;
    await markNeedsReconnect(deps, { ...args, message });
    throw new ConnectionUnavailableError(args.provider, 'needs_reconnect', message);
  }
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ProviderHttpError && (error.status === 401 || error.status === 403);
}
