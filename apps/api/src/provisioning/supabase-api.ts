import { ProviderHttpError } from '@zerotomvp/providers';
import { UserActionRequiredError } from './errors.js';

const API = 'https://api.supabase.com/v1';

export interface SupabaseRequest {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  expect?: number[];
}

/**
 * Supabase reports a missing permission only when an endpoint is called - the token carries no
 * scope list at all - so the message it returns is the only signal, and it is worth reading.
 */
export async function supabaseRequest<T>(
  accessToken: string,
  request: SupabaseRequest,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ status: number; body: T | null }> {
  const response = await fetchImpl(`${API}${request.path}`, {
    method: request.method ?? 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      ...(request.body ? { 'content-type': 'application/json' } : {}),
    },
    body: request.body ? JSON.stringify(request.body) : undefined,
  });

  const text = await response.text();
  const body = text ? (safeParse(text) as T) : null;

  if (!response.ok && !(request.expect ?? []).includes(response.status)) {
    throw translate(response.status, text);
  }

  return { status: response.status, body };
}

function translate(status: number, text: string): Error {
  const message = (safeParse(text) as { message?: string } | null)?.message ?? text.slice(0, 300);

  if (/missing required scopes/i.test(message)) {
    const scope = /\(([^)]+)\)/.exec(message)?.[1] ?? 'the required permission';
    return new UserActionRequiredError(
      `zerotomvp is missing the "${scope}" permission on Supabase.`,
      'Reconnect Supabase after granting that permission to the app.',
    );
  }

  if (/free project limit|quota|exceeded|limit reached/i.test(message)) {
    return new UserActionRequiredError(
      `Supabase refused: ${message}`,
      'Choose another organization or free a project slot on Supabase, then retry.',
    );
  }

  return new ProviderHttpError('supabase', status, message);
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
