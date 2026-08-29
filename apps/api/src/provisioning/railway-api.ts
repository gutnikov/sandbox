import { ProviderHttpError } from '@zerotomvp/providers';
import { RateLimitedError, UserActionRequiredError } from './errors.js';
import { retryAfterFrom } from '../lib/rate-limit.js';

const GRAPHQL = 'https://backboard.railway.com/graphql/v2';

export interface GraphQLError {
  message: string;
  path?: (string | number)[];
  extensions?: Record<string, unknown>;
}

/**
 * Railway answers 200 with an `errors` array, so failures have to be read out of the body.
 * Two of them matter enough to name: an unauthorized field means the grant is too narrow, and
 * a plan problem is something only the user can fix on Railway.
 */
export async function railwayQuery<T>(
  accessToken: string,
  query: string,
  variables: Record<string, unknown> = {},
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<T> {
  const response = await fetchImpl(GRAPHQL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (response.status === 429) {
    const retryAfter = retryAfterFrom(response.headers) ?? new Date(Date.now() + 60_000);
    throw new RateLimitedError(retryAfter, 'Railway is rate limiting this account.');
  }

  if (!response.ok) {
    throw new ProviderHttpError('railway', response.status, (await response.text()).slice(0, 400));
  }

  const body = (await response.json()) as { data?: T; errors?: GraphQLError[] };
  if (body.errors?.length) throw translate(body.errors);
  if (!body.data) throw new ProviderHttpError('railway', 502, 'Railway returned no data');
  return body.data;
}

function translate(errors: GraphQLError[]): Error {
  const message = errors.map((error) => error.message).join('; ');

  if (/not authorized/i.test(message)) {
    // The token is valid but the grant does not cover this field.
    return new ProviderHttpError('railway', 403, message);
  }

  if (/plan|subscription|payment|billing|limit|quota/i.test(message)) {
    return new UserActionRequiredError(
      `Railway refused: ${message}`,
      'Check the workspace plan and payment method on Railway, then retry.',
    );
  }

  return new ProviderHttpError('railway', 400, message);
}
