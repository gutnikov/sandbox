import { z } from 'zod';
import {
  ConnectionView,
  ProviderId,
  SandboxView,
  SessionView,
  TargetChoice,
} from '@zerotomvp/contract';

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

const TargetsResponse = z.object({ choices: z.array(TargetChoice) });

export function fetchSandbox(): Promise<SandboxView> {
  return get('/api/sandbox', SandboxView);
}

export function fetchTargets(provider: ProviderId): Promise<TargetChoice[]> {
  return get(`/api/sandbox/targets/${provider}`, TargetsResponse).then((body) => body.choices);
}

async function post<T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`${path} responded ${response.status}`);
  return schema.parse(await response.json());
}

export function chooseTarget(provider: ProviderId, choice: TargetChoice): Promise<SandboxView> {
  return post(`/api/sandbox/targets/${provider}`, SandboxView, choice);
}

export function retryStep(step: string): Promise<SandboxView> {
  return post(`/api/sandbox/steps/${step}/retry`, SandboxView);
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
