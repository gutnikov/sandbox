import { describe, expect, it } from 'vitest';
import { createRateLimiter, retryAfterFrom } from '../src/lib/rate-limit.js';

/** A clock we control, so the test asserts spacing rather than waiting for it. */
function fakeClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
    advance: (ms: number) => {
      current += ms;
    },
    elapsed: () => current - start,
  };
}

const limits = {
  github: { perSecond: 5, burst: 2 },
  railway: { perSecond: 5, burst: 2 },
  supabase: { perSecond: 5, burst: 2 },
  cloudflare: { perSecond: 5, burst: 2 },
};

describe('rate limiter', () => {
  it('spaces a burst instead of rejecting it', async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter(limits, clock);

    for (let i = 0; i < 6; i += 1) {
      await limiter.acquire('github', 'user-1');
    }

    // Two are free from the burst, the rest are paced at five per second.
    expect(clock.elapsed()).toBeGreaterThanOrEqual(800);
    expect(clock.elapsed()).toBeLessThan(2000);
  });

  it('meters each user separately', async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter(limits, clock);

    await limiter.acquire('github', 'user-1');
    await limiter.acquire('github', 'user-1');
    const afterFirstUser = clock.elapsed();

    await limiter.acquire('github', 'user-2');
    await limiter.acquire('github', 'user-2');

    expect(clock.elapsed()).toBe(afterFirstUser);
  });

  it('meters each provider separately', async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter(limits, clock);

    await limiter.acquire('github', 'user-1');
    await limiter.acquire('github', 'user-1');
    const afterGithub = clock.elapsed();

    await limiter.acquire('railway', 'user-1');

    expect(clock.elapsed()).toBe(afterGithub);
  });

  it('holds every caller until a provider-declared pause expires', async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter(limits, clock);

    limiter.pauseUntil('github', 'user-1', new Date(clock.now() + 30_000));
    await limiter.acquire('github', 'user-1');

    expect(clock.elapsed()).toBeGreaterThanOrEqual(30_000);
  });
});

describe('retryAfterFrom', () => {
  const now = () => 1_000_000;

  it('reads Retry-After in seconds', () => {
    const at = retryAfterFrom(new Headers({ 'retry-after': '120' }), now);
    expect(at?.getTime()).toBe(1_000_000 + 120_000);
  });

  it('reads Retry-After as an HTTP date', () => {
    const when = new Date('2026-08-28T12:00:00Z');
    const at = retryAfterFrom(new Headers({ 'retry-after': when.toUTCString() }), now);
    expect(at?.getTime()).toBe(when.getTime());
  });

  it('reads an exhausted GitHub rate limit window', () => {
    const at = retryAfterFrom(
      new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1787940000' }),
      now,
    );
    expect(at?.getTime()).toBe(1_787_940_000_000);
  });

  it('ignores a rate limit window that still has room', () => {
    expect(
      retryAfterFrom(
        new Headers({ 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1787940000' }),
        now,
      ),
    ).toBeNull();
  });

  it('returns null when the provider said nothing', () => {
    expect(retryAfterFrom(new Headers(), now)).toBeNull();
  });
});
