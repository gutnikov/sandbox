import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { ProviderId } from '@zerotomvp/contract';
import type { AppEnv } from '../server.js';
import type { Services } from '../services.js';
import {
  OAUTH_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  issueSession,
  revokeSession,
} from '../auth/sessions.js';
import { upsertGithubUser } from '../domain/users.js';
import { ensureSandbox } from '../domain/sandboxes.js';
import {
  consumeAuthorization,
  startAuthorization,
  type ConsumeRejection,
} from '../oauth/authorization.js';
import { beginConnecting, completeConnection } from '../oauth/connections.js';
import { recordAudit } from '../lib/audit.js';

/** Every failure the user can hit here, phrased for a person rather than a log. */
const rejectionMessages: Record<ConsumeRejection | 'denied' | 'provider_error', string> = {
  unknown_state: 'We could not verify that sign-in attempt. Please start again.',
  state_reused: 'That sign-in link was already used. Please start again.',
  state_expired: 'That sign-in attempt expired. Please start again.',
  wrong_browser: 'We could not verify that sign-in attempt in this browser. Please start again.',
  wrong_session: 'We could not verify that sign-in attempt. Please start again.',
  denied: 'Access was not granted, so nothing was created.',
  provider_error: 'The provider could not be reached. Please try again.',
};

export function authRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const { config, db, cipher, registry, log } = services;

  const cookieOptions = {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: 'Lax',
    path: '/',
  } as const;

  const back = (path: string, params: Record<string, string> = {}) => {
    const url = new URL(path, config.APP_URL);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.toString();
  };

  routes.get('/:provider/start', async (c) => {
    const parsed = ProviderId.safeParse(c.req.param('provider'));
    if (!parsed.success) return c.json({ error: 'unknown_provider' }, 404);
    const provider = parsed.data;

    if (!config.isProviderEnabled(provider)) {
      return c.redirect(back('/', { error: `${provider} is not available yet` }));
    }

    const viewer = c.var.viewer;
    // Only GitHub can start without a session: it is the platform's sign-in.
    if (!viewer && provider !== 'github') {
      return c.redirect(back('/', { error: 'Sign in first, then connect this provider.' }));
    }

    if (viewer) await beginConnecting(services, { userId: viewer.userId, provider });

    const started = await startAuthorization(
      { db, cipher },
      {
        provider,
        userId: viewer?.userId ?? null,
        sessionId: viewer?.sessionId ?? null,
        redirectTo: c.req.query('redirect_to') ?? null,
      },
    );

    setCookie(c, OAUTH_COOKIE, started.browserBinding, { ...cookieOptions, maxAge: 600 });

    return c.redirect(
      registry[provider].authorizeUrl(services.clients(provider), {
        state: started.state,
        codeVerifier: started.codeVerifier,
      }),
    );
  });

  routes.get('/:provider/callback', async (c) => {
    const parsed = ProviderId.safeParse(c.req.param('provider'));
    if (!parsed.success) return c.json({ error: 'unknown_provider' }, 404);
    const provider = parsed.data;

    const denied = c.req.query('error');
    if (denied) {
      log.info({ provider, denied }, 'authorization denied at the provider');
      return c.redirect(back('/', { error: rejectionMessages.denied }));
    }

    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state) {
      return c.redirect(back('/', { error: rejectionMessages.unknown_state }));
    }

    const consumed = await consumeAuthorization(
      { db, cipher },
      {
        state,
        browserBinding: getCookie(c, OAUTH_COOKIE) ?? null,
        sessionId: c.var.viewer?.sessionId ?? null,
      },
    );
    deleteCookie(c, OAUTH_COOKIE, cookieOptions);

    if (!consumed.ok) {
      await recordAudit(db, {
        action: 'connection.callback_rejected',
        provider,
        succeeded: false,
        userId: c.var.viewer?.userId ?? null,
        detail: { reason: consumed.reason },
      });
      return c.redirect(back('/', { error: rejectionMessages[consumed.reason] }));
    }

    let tokens;
    let account;
    try {
      const adapter = registry[provider];
      tokens = await adapter.exchangeCode(services.clients(provider), {
        code,
        codeVerifier: consumed.codeVerifier,
      });
      account = await adapter.identify(tokens.accessToken);
    } catch (error) {
      log.error({ err: error, provider }, 'authorization exchange failed');
      return c.redirect(back('/', { error: rejectionMessages.provider_error }));
    }

    let userId = consumed.userId;

    if (provider === 'github' && !userId) {
      const user = await upsertGithubUser(db, {
        id: Number(account.ref),
        login: account.label,
        avatarUrl: account.avatarUrl ?? null,
      });
      userId = user.id;

      const session = await issueSession({ db }, user.id);
      setCookie(c, SESSION_COOKIE, session.token, {
        ...cookieOptions,
        maxAge: SESSION_TTL_MS / 1000,
      });
    }

    if (!userId) {
      return c.redirect(back('/', { error: rejectionMessages.unknown_state }));
    }

    const result = await completeConnection(services, { userId, provider, tokens, account });

    // The sandbox exists from the moment the account does, so the project page has steps to show
    // and the runner has work to claim.
    if (provider === 'github' && result.ok) {
      await ensureSandbox(db, { userId, login: account.label });
    }

    const destination = consumed.redirectTo ?? '/';

    return c.redirect(result.ok ? back(destination) : back(destination, { error: result.message }));
  });

  routes.post('/signout', async (c) => {
    await revokeSession({ db }, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, cookieOptions);
    return c.json({ ok: true });
  });

  return routes;
}
