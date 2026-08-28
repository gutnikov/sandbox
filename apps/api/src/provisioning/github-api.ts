import { ProviderHttpError } from '@zerotomvp/providers';
import { retryAfterFrom } from '../lib/rate-limit.js';
import { RateLimitedError, UserActionRequiredError } from './errors.js';

const API = 'https://api.github.com';

export interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  private: boolean;
  default_branch: string;
  description: string | null;
}

export interface GithubRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  /** Statuses the caller handles itself instead of treating as failures. */
  expect?: number[];
}

export interface GithubResponse<T> {
  status: number;
  body: T | null;
}

/**
 * One place where GitHub's answers become our vocabulary: rate limiting becomes a scheduled
 * retry, everything else becomes a ProviderHttpError the classifier already understands.
 */
export async function githubRequest<T>(
  accessToken: string,
  request: GithubRequest,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<GithubResponse<T>> {
  const response = await fetchImpl(`${API}${request.path}`, {
    method: request.method ?? 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(request.body ? { 'content-type': 'application/json' } : {}),
    },
    body: request.body ? JSON.stringify(request.body) : undefined,
  });

  if (response.status === 403 || response.status === 429) {
    const retryAfter = retryAfterFrom(response.headers);
    if (retryAfter) {
      throw new RateLimitedError(
        retryAfter,
        `GitHub is rate limiting this account until ${retryAfter.toISOString()}.`,
      );
    }
    // A 403 that is not rate limiting means the grant is too narrow for what we are doing.
    // Saying "reconnect and grant repository access" is more useful than the raw refusal.
    if (!(request.expect ?? []).includes(response.status)) {
      throw new UserActionRequiredError(
        'GitHub refused the request: repository access was not granted.',
        'Reconnect GitHub and allow it to create a repository.',
      );
    }
  }

  const text = await response.text();
  const body = text ? (safeParse(text) as T) : null;

  if (!response.ok && !(request.expect ?? []).includes(response.status)) {
    throw new ProviderHttpError('github', response.status, text.slice(0, 400));
  }

  return { status: response.status, body };
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
