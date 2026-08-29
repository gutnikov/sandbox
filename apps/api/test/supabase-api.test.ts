import { describe, expect, it, vi } from 'vitest';
import { ProviderHttpError } from '@zerotomvp/providers';
import { supabaseRequest } from '../src/provisioning/supabase-api.js';
import { UserActionRequiredError } from '../src/provisioning/errors.js';
import { classifyFailure } from '../src/provisioning/errors.js';

function respond(body: unknown, status = 200) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  ) as unknown as typeof globalThis.fetch;
}

describe('supabase failures a user can fix', () => {
  it('turns a missing scope into a reconnect, naming the permission', async () => {
    const fetchImpl = respond(
      { message: 'OAuth token missing required scopes (projects_read) for GET /v1/projects' },
      403,
    );

    const error = await supabaseRequest('t', { path: '/projects' }, fetchImpl).catch((e) => e);

    expect(error).toBeInstanceOf(UserActionRequiredError);
    expect(error.message).toContain('projects_read');
    expect(error.remedy).toMatch(/reconnect supabase/i);
  });

  it('turns a free-tier limit into a choice the user can make', async () => {
    const fetchImpl = respond(
      { message: 'You have reached the free project limit for this organization' },
      403,
    );

    const error = await supabaseRequest('t', { path: '/projects' }, fetchImpl).catch((e) => e);

    expect(error).toBeInstanceOf(UserActionRequiredError);
    expect(error.remedy).toMatch(/another organization|free a project slot/i);
  });

  it('leaves a provider outage as a provider error, not the user’s problem', async () => {
    const fetchImpl = respond({ message: 'internal error' }, 503);

    const error = await supabaseRequest('t', { path: '/projects' }, fetchImpl).catch((e) => e);

    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(classifyFailure(error, 'ref').blame).toBe('provider_outage');
  });

  it('does not treat an expected status as a failure', async () => {
    const fetchImpl = respond({ message: 'Not Found' }, 404);
    const result = await supabaseRequest('t', { path: '/projects/x', expect: [404] }, fetchImpl);
    expect(result.status).toBe(404);
  });

  it('parks a quota failure for the user instead of retrying on a timer', () => {
    const failure = classifyFailure(
      new UserActionRequiredError(
        'You have reached the free project limit for this organization',
        'Choose another organization or free a project slot on Supabase, then retry.',
      ),
      'ref',
    );

    expect(failure.paused).toBe(true);
    expect(failure.blame).toBe('user_provider_account');
    expect(failure.retryable).toBe(true);
  });
});
