import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { ProviderId } from '@zerotomvp/contract';
import { loadConfig, type ProviderCredentials } from '../src/config.js';

/**
 * Completes a real authorization by hand and reports what the provider actually granted:
 * scopes, refresh token, access token lifetime, account identity. This is the verification
 * for tasks 1.1, 1.3, 1.4 and 1.6, and its GitHub token feeds the GHCR spike (task 1.2).
 * Throwaway code: packages/providers owns the production path.
 */
interface ProbeProvider {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  pkce: boolean;
  /** How the client authenticates at the token endpoint. */
  tokenAuth: 'basic' | 'json-body';
  /** Reads back who the token belongs to, proving it works against the real API. */
  identify(accessToken: string): Promise<string>;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text.slice(0, 300) };
  }
}

const providers: Record<ProviderId, ProbeProvider> = {
  github: {
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scopes: ['repo', 'read:packages', 'read:user'],
    pkce: false,
    tokenAuth: 'json-body',
    async identify(token) {
      const res = await fetch('https://api.github.com/user', {
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      });
      const user = (await readJson(res)) as { login?: string; id?: number };
      return `${user.login} (id ${user.id}) | header scopes: ${res.headers.get('x-oauth-scopes')}`;
    },
  },
  supabase: {
    authorizeUrl: 'https://api.supabase.com/v1/oauth/authorize',
    tokenUrl: 'https://api.supabase.com/v1/oauth/token',
    scopes: [],
    pkce: true,
    tokenAuth: 'basic',
    async identify(token) {
      const res = await fetch('https://api.supabase.com/v1/organizations', {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = await readJson(res);
      const orgs = Array.isArray(body) ? (body as { name?: string; id?: string }[]) : [];
      return res.ok
        ? `organizations reachable: ${orgs.map((o) => o.name ?? o.id).join(', ') || '(none)'}`
        : `GET /v1/organizations -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`;
    },
  },
  railway: {
    authorizeUrl: 'https://backboard.railway.com/oauth/auth',
    tokenUrl: 'https://backboard.railway.com/oauth/token',
    scopes: ['openid', 'offline_access', 'workspace:admin'],
    pkce: true,
    tokenAuth: 'basic',
    async identify(token) {
      const res = await fetch('https://backboard.railway.com/oauth/me', {
        headers: { authorization: `Bearer ${token}` },
      });
      const me = await readJson(res);
      return res.ok ? JSON.stringify(me).slice(0, 200) : `GET /oauth/me -> ${res.status}`;
    },
  },
  cloudflare: {
    authorizeUrl: 'https://dash.cloudflare.com/oauth2/auth',
    tokenUrl: 'https://dash.cloudflare.com/oauth2/token',
    // A client may only request scopes it was registered with, and Cloudflare names them
    // after the dashboard checkboxes: "Read" is `.read`, "Edit" is `.write`. `openid` and
    // `offline_access` are refused unless the client itself was registered with them.
    scopes: ['zone.read', 'dns.read', 'dns.write', 'offline_access'],
    pkce: true,
    tokenAuth: 'basic',
    async identify(token) {
      const res = await fetch('https://api.cloudflare.com/client/v4/zones?per_page=5', {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await readJson(res)) as { result?: { name?: string }[] };
      return res.ok
        ? `zones reachable: ${(body.result ?? []).map((z) => z.name).join(', ') || '(none)'}`
        : `GET /client/v4/zones -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`;
    },
  },
};

const requested = process.argv[2] ?? 'github';
const parsedProvider = ProviderId.safeParse(requested);
if (!parsedProvider.success) {
  throw new Error(
    `unknown provider "${requested}" - use one of ${Object.keys(providers).join(', ')}`,
  );
}
const providerId = parsedProvider.data;
const probe = providers[providerId];

/** Second argument overrides the scope list, for probing what a provider actually accepts. */
const scopeOverride = process.argv.slice(3).find((arg) => !arg.startsWith('--'));
if (scopeOverride !== undefined) {
  probe.scopes = scopeOverride.split(/[\s,]+/).filter(Boolean);
}
/** `--no-pkce` isolates PKCE as the cause when a consent screen fails for no stated reason. */
if (process.argv.includes('--no-pkce')) probe.pkce = false;

const config = loadConfig();
const credentials: ProviderCredentials | null = config.providerCredentials(providerId);
if (!credentials) throw new Error(`${providerId} is not configured in .env`);

const redirectUri = config.redirectUri(providerId);
const port = Number(new URL(config.APP_URL).port || 80);
const state = randomBytes(16).toString('base64url');
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');

const authorizeUrl = new URL(probe.authorizeUrl);
authorizeUrl.searchParams.set('client_id', credentials.clientId);
authorizeUrl.searchParams.set('redirect_uri', redirectUri);
authorizeUrl.searchParams.set('response_type', 'code');
authorizeUrl.searchParams.set('state', state);
if (probe.scopes.length) authorizeUrl.searchParams.set('scope', probe.scopes.join(' '));
if (probe.pkce) {
  authorizeUrl.searchParams.set('code_challenge', challenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
}

async function exchange(code: string): Promise<Record<string, unknown>> {
  if (probe.tokenAuth === 'json-body') {
    const res = await fetch(probe.tokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: credentials!.clientId,
        client_secret: credentials!.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
    return readJson(res);
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });
  if (probe.pkce) form.set('code_verifier', verifier);
  const basic = Buffer.from(`${credentials!.clientId}:${credentials!.clientSecret}`).toString(
    'base64',
  );
  const res = await fetch(probe.tokenUrl, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${basic}`,
    },
    body: form,
  });
  return readJson(res);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', config.APP_URL);
  if (!url.pathname.endsWith('/callback')) {
    res.writeHead(404).end('not the callback');
    return;
  }

  const stop = (message: string, failed = false) => {
    res
      .writeHead(failed ? 400 : 200, { 'content-type': 'text/html; charset=utf-8' })
      .end(`<h1>${message}</h1>`);
    server.close();
    if (failed) process.exitCode = 1;
  };

  const error = url.searchParams.get('error_description') ?? url.searchParams.get('error');
  if (error) {
    console.error(`\n${providerId} refused the authorization: ${error}`);
    return stop('Authorization failed - check the terminal', true);
  }
  if (url.searchParams.get('state') !== state) {
    console.error('\nState value did not come back unchanged - aborting.');
    return stop('State mismatch - aborting', true);
  }

  const token = await exchange(url.searchParams.get('code') ?? '');
  const accessToken = token.access_token as string | undefined;
  if (!accessToken) {
    console.error(`\nToken exchange failed: ${JSON.stringify(token).slice(0, 400)}`);
    return stop('Token exchange failed - check the terminal', true);
  }

  console.log(`\n${providerId}: authorization complete`);
  console.log(`  granted scopes:  ${(token.scope as string) ?? '(not reported)'}`);
  console.log(`  refresh token:   ${token.refresh_token ? 'yes' : 'no'}`);
  console.log(`  expires_in:      ${token.expires_in ?? '(not reported)'}`);
  console.log(`  token type:      ${token.token_type ?? '(not reported)'}`);
  console.log(`  api check:       ${await probe.identify(accessToken)}`);

  const outFile = path.resolve(import.meta.dirname, `../.probe-token-${providerId}.json`);
  writeFileSync(
    outFile,
    JSON.stringify(
      {
        provider: providerId,
        scope: token.scope ?? null,
        access_token: accessToken,
        refresh_token: token.refresh_token ?? null,
        expires_in: token.expires_in ?? null,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log(`\n  saved to ${outFile} (gitignored)`);

  stop('Authorized. Close this tab and go back to the terminal.');
});

/** A probe that never receives its callback would hold the port forever. */
const timeout = setTimeout(
  () => {
    console.error(`\nNo callback within 5 minutes - giving up and freeing port ${port}.`);
    server.close();
    process.exitCode = 1;
  },
  5 * 60 * 1000,
);
server.on('close', () => clearTimeout(timeout));

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `\nPort ${port} is busy - an earlier probe or the dev server is still holding it.` +
        `\nFree it with:  lsof -ti:${port} | xargs kill`,
    );
    process.exitCode = 1;
    return;
  }
  throw error;
});

server.listen(port, () => {
  console.log(`Probing ${providerId}. Listening on ${redirectUri}`);
  console.log(
    `Requesting scopes: ${probe.scopes.join(' ') || '(none)'}${probe.pkce ? ' | PKCE on' : ' | PKCE off'}`,
  );
  console.log('Opening the browser. If nothing happens, open this URL yourself:\n');
  console.log(`${authorizeUrl.toString()}\n`);
  spawn('open', [authorizeUrl.toString()], { stdio: 'ignore', detached: true }).unref();
});
