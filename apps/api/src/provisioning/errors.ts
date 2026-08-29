import type { FailureBlame, StepFailure } from '@zerotomvp/contract';
import { ProviderHttpError } from '@zerotomvp/providers';
import { ConnectionUnavailableError } from '../oauth/credentials.js';
import { redactString } from '../lib/redact.js';

/** Raised by a step handler when the user's provider account is what stands in the way. */
export class UserActionRequiredError extends Error {
  constructor(
    message: string,
    readonly remedy: string,
    readonly retryable = true,
  ) {
    super(message);
    this.name = 'UserActionRequiredError';
  }
}

/**
 * Raised when the step cannot proceed until the user picks a target: a Railway workspace, a
 * Supabase organization, a Cloudflare zone. Not a failure - nothing went wrong yet.
 */
export class ChoiceRequiredError extends Error {
  constructor(
    readonly prompt: string,
    message = prompt,
  ) {
    super(message);
    this.name = 'ChoiceRequiredError';
  }
}

/**
 * Raised while a provider finishes something on its own schedule - creating a project takes
 * minutes. The step steps aside rather than holding a worker, and comes back on its own.
 */
export class ProviderNotReadyError extends Error {
  constructor(
    readonly retryAfter: Date,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderNotReadyError';
  }
}

/** Raised when the provider told us when to come back. */
export class RateLimitedError extends Error {
  constructor(
    readonly retryAfter: Date,
    message = 'the provider is rate limiting this account',
  ) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

export interface ClassifiedFailure extends StepFailure {
  blame: FailureBlame;
  /** Whether the step should wait for the user rather than being retried on a timer. */
  paused: boolean;
}

/**
 * Turns whatever a step threw into the three things the project page has to show: what happened,
 * whose move it is, and what to do next (specs/project-workspace).
 */
export function classifyFailure(error: unknown, incidentRef: string): ClassifiedFailure {
  if (error instanceof ConnectionUnavailableError) {
    return {
      blame: 'user_provider_account',
      cause: error.message,
      remedy: `Reconnect ${error.provider} to continue.`,
      incidentRef: null,
      retryable: true,
      retryAfter: null,
      paused: true,
    };
  }

  if (error instanceof RateLimitedError) {
    return {
      blame: 'provider_outage',
      cause: error.message,
      remedy: null,
      incidentRef: null,
      retryable: true,
      retryAfter: error.retryAfter.toISOString(),
      paused: false,
    };
  }

  if (error instanceof UserActionRequiredError) {
    return {
      blame: 'user_provider_account',
      cause: error.message,
      remedy: error.remedy,
      incidentRef: null,
      retryable: error.retryable,
      retryAfter: null,
      paused: true,
    };
  }

  if (error instanceof ProviderHttpError) {
    // 5xx and 429 are the provider's problem and worth retrying; 4xx is ours to fix.
    const providerFault = error.status >= 500 || error.status === 429;
    return {
      blame: providerFault ? 'provider_outage' : 'platform',
      cause: providerFault
        ? `${error.provider} is not responding correctly right now.`
        : redactString(error.message),
      remedy: null,
      incidentRef: providerFault ? null : incidentRef,
      retryable: true,
      retryAfter: null,
      paused: false,
    };
  }

  return {
    blame: 'platform',
    cause: 'zerotomvp failed while provisioning this step.',
    remedy: null,
    incidentRef,
    retryable: true,
    retryAfter: null,
    paused: false,
  };
}

/** Exponential backoff with jitter, capped so a stuck step keeps checking without hammering. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 15 * 60_000);
  return Math.round(base * (0.5 + random() * 0.5));
}
