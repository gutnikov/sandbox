import { ProviderHttpError } from '@zerotomvp/providers';
import { UserActionRequiredError } from './errors.js';

const API = 'https://api.cloudflare.com/client/v4';

export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
}

export interface CloudflareDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
}

interface Envelope<T> {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
}

export async function cloudflareRequest<T>(
  accessToken: string,
  request: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; path: string; body?: unknown },
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<T> {
  const response = await fetchImpl(`${API}${request.path}`, {
    method: request.method ?? 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      ...(request.body ? { 'content-type': 'application/json' } : {}),
    },
    body: request.body ? JSON.stringify(request.body) : undefined,
  });

  const body = (await response.json().catch(() => null)) as Envelope<T> | null;

  if (!response.ok || !body?.success) {
    const message =
      body?.errors?.map((error) => error.message).join('; ') ?? `HTTP ${response.status}`;
    // Cloudflare answers 403 both for a missing scope and for a zone the grant does not cover.
    if (response.status === 403) {
      throw new UserActionRequiredError(
        `Cloudflare refused: ${message}`,
        'Reconnect Cloudflare and grant DNS edit access to the zone you want to use.',
      );
    }
    throw new ProviderHttpError('cloudflare', response.status, message);
  }

  return body.result;
}

export function listZones(
  accessToken: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<CloudflareZone[]> {
  return cloudflareRequest<CloudflareZone[]>(
    accessToken,
    { path: '/zones?per_page=50' },
    fetchImpl,
  );
}

export function findRecords(
  accessToken: string,
  zoneId: string,
  name: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<CloudflareDnsRecord[]> {
  return cloudflareRequest<CloudflareDnsRecord[]>(
    accessToken,
    { path: `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}` },
    fetchImpl,
  );
}
