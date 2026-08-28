import { z } from 'zod';

/** The four providers a sandbox is wired to. Order is the order shown on the project page. */
export const providerIds = ['github', 'supabase', 'railway', 'cloudflare'] as const;
export const ProviderId = z.enum(providerIds);
export type ProviderId = z.infer<typeof ProviderId>;

/**
 * One connection lifecycle, identical for every provider.
 * See specs/provider-connections - "Every provider uses the same connection lifecycle".
 */
export const connectionStates = [
  'not_connected',
  'connecting',
  'connected',
  'needs_reconnect',
  'disconnected',
] as const;
export const ConnectionState = z.enum(connectionStates);
export type ConnectionState = z.infer<typeof ConnectionState>;

/** Secret-free projection of a connection. Nothing here may ever hold token material. */
export const ConnectionView = z.object({
  provider: ProviderId,
  state: ConnectionState,
  /** Human label of the provider account, e.g. a GitHub login. Null while not connected. */
  accountLabel: z.string().nullable(),
  grantedScopes: z.array(z.string()),
  connectedAt: z.string().datetime().nullable(),
  /** Why the connection needs attention, already mapped for humans. */
  message: z.string().nullable(),
});
export type ConnectionView = z.infer<typeof ConnectionView>;
