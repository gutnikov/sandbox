import type { ConnectionView, ProviderId } from '@zerotomvp/contract';
import type { providerConnections } from '../db/schema.js';

type ConnectionRow = typeof providerConnections.$inferSelect;

/**
 * The only way a connection reaches a client. Built field by field so a new secret
 * column cannot leak by being added to the table (specs/provider-connections).
 */
export function toConnectionView(row: ConnectionRow): ConnectionView {
  return {
    provider: row.provider,
    state: row.state,
    accountLabel: row.accountLabel,
    grantedScopes: row.grantedScopes,
    connectedAt: row.connectedAt?.toISOString() ?? null,
    message: row.message,
  };
}

/** A card exists for every provider, even before the user has connected it. */
export function emptyConnectionView(provider: ProviderId): ConnectionView {
  return {
    provider,
    state: 'not_connected',
    accountLabel: null,
    grantedScopes: [],
    connectedAt: null,
    message: null,
  };
}
