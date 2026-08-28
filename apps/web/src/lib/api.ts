import { z } from 'zod';
import { ConnectionView, ProviderId, SessionView } from '@zerotomvp/contract';

const ConnectionsResponse = z.object({
  connections: z.array(ConnectionView),
  previews: z.record(ProviderId, z.array(z.string())),
  available: z.record(ProviderId, z.boolean()),
});
export type ConnectionsResponse = z.infer<typeof ConnectionsResponse>;

async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`${path} responded ${response.status}`);
  return schema.parse(await response.json());
}

export function fetchSession(): Promise<SessionView> {
  return get('/api/session', SessionView);
}

export function fetchConnections(): Promise<ConnectionsResponse> {
  return get('/api/connections', ConnectionsResponse);
}

export async function disconnectProvider(provider: ProviderId): Promise<void> {
  const response = await fetch(`/api/connections/${provider}/disconnect`, {
    method: 'POST',
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error(`disconnect responded ${response.status}`);
}

export async function signOut(): Promise<void> {
  await fetch('/api/auth/signout', { method: 'POST', credentials: 'same-origin' });
}

/** Full page navigation: the OAuth dance leaves and returns to the app. */
export function startAuthorization(provider: ProviderId, redirectTo?: string): void {
  const url = new URL(`/api/auth/${provider}/start`, window.location.origin);
  if (redirectTo) url.searchParams.set('redirect_to', redirectTo);
  window.location.href = url.toString();
}

export const providerLabels: Record<ProviderId, string> = {
  github: 'GitHub',
  supabase: 'Supabase storage',
  railway: 'Railway hosting',
  cloudflare: 'Cloudflare domain',
};
