import type { ProviderId } from '@zerotomvp/contract';

export interface RateLimit {
  /** Sustained requests per second. */
  perSecond: number;
  /** Burst allowance on top of the sustained rate. */
  burst: number;
}

/**
 * Provider limits are per user, so the bucket key is user + provider.
 * Numbers come from docs/providers.md; they are deliberately below the published ceilings.
 */
export const providerRateLimits: Record<ProviderId, RateLimit> = {
  github: { perSecond: 5, burst: 10 },
  // Railway Hobby allows 10 req/s and 1000 req/h.
  railway: { perSecond: 5, burst: 10 },
  supabase: { perSecond: 5, burst: 10 },
  cloudflare: { perSecond: 4, burst: 8 },
};

export interface RateLimiterDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RateLimiter {
  /** Resolves when the caller may proceed; never rejects, so a burst is spaced, not dropped. */
  acquire(provider: ProviderId, userId: string): Promise<void>;
  /** Honors Retry-After and reset headers by holding every caller on that key until then. */
  pauseUntil(provider: ProviderId, userId: string, until: Date): void;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
  pausedUntil: number;
}

export function createRateLimiter(
  limits: Record<ProviderId, RateLimit> = providerRateLimits,
  { now = Date.now, sleep = defaultSleep }: RateLimiterDeps = {},
): RateLimiter {
  const buckets = new Map<string, Bucket>();

  function bucketFor(key: string, limit: RateLimit): Bucket {
    const existing = buckets.get(key);
    if (existing) return existing;
    const created: Bucket = { tokens: limit.burst, updatedAt: now(), pausedUntil: 0 };
    buckets.set(key, created);
    return created;
  }

  return {
    async acquire(provider, userId) {
      const limit = limits[provider];
      const key = `${provider}:${userId}`;

      for (;;) {
        const bucket = bucketFor(key, limit);
        const current = now();

        if (bucket.pausedUntil > current) {
          await sleep(bucket.pausedUntil - current);
          continue;
        }

        const elapsed = (current - bucket.updatedAt) / 1000;
        bucket.tokens = Math.min(limit.burst, bucket.tokens + elapsed * limit.perSecond);
        bucket.updatedAt = current;

        if (bucket.tokens >= 1) {
          bucket.tokens -= 1;
          return;
        }

        await sleep(Math.ceil(((1 - bucket.tokens) / limit.perSecond) * 1000));
      }
    },

    pauseUntil(provider, userId, until) {
      const key = `${provider}:${userId}`;
      const bucket = bucketFor(key, limits[provider]);
      bucket.pausedUntil = Math.max(bucket.pausedUntil, until.getTime());
    },
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Providers say "come back later" in three different dialects.
 * Returns null when the response carries no such instruction.
 */
export function retryAfterFrom(headers: Headers, now = () => Date.now()): Date | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return new Date(now() + seconds * 1000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return new Date(date);
  }

  // GitHub reports the primary rate limit as an epoch-seconds reset.
  const remaining = headers.get('x-ratelimit-remaining');
  const reset = headers.get('x-ratelimit-reset');
  if (remaining === '0' && reset) {
    const epoch = Number(reset);
    if (Number.isFinite(epoch)) return new Date(epoch * 1000);
  }

  return null;
}
