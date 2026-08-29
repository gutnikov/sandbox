import { eq } from 'drizzle-orm';
import { loadConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { deployEvents, sandboxes, users } from '../src/db/schema.js';
import { findSandboxForUser, buildSandboxView } from '../src/domain/sandboxes.js';
import { listSteps } from '../src/provisioning/steps.js';

/**
 * The end-to-end acceptance check from specs/build-and-deploy-pipeline, run against whatever
 * the platform actually built. Every assertion is about the outside world - what a URL answers,
 * what a response contains - rather than about our own bookkeeping.
 */
const login = process.argv[2] ?? 'gutnikov';
const config = loadConfig();
const services = createServices(config);

const results: { ok: boolean; name: string; detail: string }[] = [];

function check(name: string, ok: boolean, detail = '') {
  results.push({ ok, name, detail });
}

async function get(url: string, init: RequestInit = {}) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    return { status: response.status, text: await response.text(), headers: response.headers };
  } catch (error) {
    return { status: 0, text: String(error), headers: new Headers() };
  }
}

const [user] = await services.db.select().from(users).where(eq(users.githubLogin, login));
if (!user) throw new Error(`no account for ${login}`);
const sandbox = await findSandboxForUser(services.db, user.id);
if (!sandbox) throw new Error('no sandbox');

const steps = await listSteps({ db: services.db }, sandbox.id);
const view = await buildSandboxView(services, sandbox);

// 1. Every provisioning step reached a terminal, successful state.
const unfinished = steps.filter((step) => step.state !== 'succeeded');
check(
  'every provisioning step succeeded',
  unfinished.length === 0,
  unfinished.map((step) => `${step.id}=${step.state}`).join(', '),
);

// 2. The bound domain serves the sandbox over HTTPS.
const address = sandbox.liveUrl ?? sandbox.hostingUrl;
check('an address is recorded', Boolean(address), address ?? '');

if (address) {
  const page = await get(address);
  check(
    'the address serves the sandbox page',
    page.status === 200 && page.text.includes('<html'),
    `HTTP ${page.status}`,
  );

  const health = await get(`${address}/healthz`);
  check('the app reports itself healthy', health.status === 200, health.text.slice(0, 80));

  // 3. Storage is reachable from the running app.
  const storage = await get(`${address}/health/storage`);
  const storageBody = storage.text;
  check(
    'the running app reaches its storage bucket',
    storage.status === 200 && storageBody.includes('"reachable":true'),
    storageBody.slice(0, 120),
  );
}

// 4. The API projection carries no credential material.
const serialized = JSON.stringify(view);
const credentialShapes = [
  /gho_[A-Za-z0-9]{16,}/,
  /sbp_[A-Za-z0-9]{20,}/,
  /eyJ[A-Za-z0-9_-]{20,}\./,
  /sb_secret_/,
];
check(
  'the sandbox projection carries no credentials',
  !credentialShapes.some((shape) => shape.test(serialized)),
  '',
);

// 5. A deployment was observed and recorded.
const events = await services.db
  .select()
  .from(deployEvents)
  .where(eq(deployEvents.sandboxId, sandbox.id));
check('a deployment was recorded', events.length > 0, `${events.length} event(s)`);

// 6. The sandbox is only called live when the domain is verified.
const [row] = await services.db.select().from(sandboxes).where(eq(sandboxes.id, sandbox.id));
check(
  'live only means a verified domain',
  !row?.liveUrl || steps.find((step) => step.id === 'domain_verify')?.state === 'succeeded',
  row?.liveUrl ?? 'no live url yet',
);

console.log(`\nacceptance for ${login} — sandbox ${sandbox.slug}\n`);
for (const result of results) {
  console.log(
    `  ${result.ok ? 'pass' : 'FAIL'}  ${result.name}${result.detail ? `  (${result.detail})` : ''}`,
  );
}
const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed\n`);
process.exit(failed === 0 ? 0 : 1);
