## Context

See `proposal.md` - Why. This is a greenfield repository: there is no existing code, schema, or spec to be compatible with, so every decision below is a first choice rather than a migration.

The shape of the product is dictated by one fact: **zerotomvp owns nothing at runtime**. Every resource lives in the user's own GitHub, Supabase, Railway and Cloudflare accounts, reached through OAuth tokens the user granted. The platform is an orchestrator over four third-party APIs that are slow, asynchronous, rate limited, occasionally down, and not idempotent. That, not the UI, is the hard part.

Provider constraints that shape the design (verified August 2026):

| Provider | Auth for third parties | Notable constraints |
| --- | --- | --- |
| GitHub | OAuth App (classic); tokens expire (8 h access, ~184 day refresh, refresh token rotates on use) because expiring user authorization is on by default for apps created now | `POST /repos/{owner}/{repo}/generate` is documented for OAuth app tokens and classic PATs - **GitHub App installation tokens cannot create a repository owned by a user**. Scopes are coarse: `repo` means all repositories. Primary rate limit 5000 req/h per user; secondary limits on content-creating calls. |
| Supabase | OAuth 2.0 integration; authorize `https://api.supabase.com/v1/oauth/authorize`, token `POST /v1/oauth/token` | Access tokens are short lived; refresh required. Project creation is **asynchronous** - the project is not usable until it reports healthy, typically minutes. Database password must be supplied by the integration. Free tier caps active projects per organization. Storage buckets are not part of the Management API: they are created against the project's own Storage API with a project key. Rate limits are per user and per scope. |
| Railway | OAuth 2.0 + OIDC ("Login with Railway"), Web (confidential) app created in workspace Developer settings, no review gate for third-party users; at consent the user picks which workspaces or projects the token may touch | Access tokens expire after **1 hour**; `offline_access` is required to get a refresh token. Single GraphQL endpoint `https://backboard.railway.com/graphql/v2`. Rate limits by plan: Hobby 1000 req/h and 10 req/s, Pro 10000 req/h and 50 req/s. **No free tier** - the user's workspace needs billing. |
| Cloudflare | Self-managed OAuth clients (shipped June 2026), created under Manage account > OAuth clients | OAuth clients are **private by default - only members of the account that created them can authorize**. Going public requires verifying the client domain with a TXT record carrying the `cloudflare_oauth_client_publisher=` prefix, which Cloudflare polls for up to two days; switching a client to public is **permanent**. Scopes are per-client and named after the dashboard checkboxes (`zone.read`, `dns.read`, `dns.write`); a client may request nothing beyond what it was registered with, and `openid`/`offline_access` are refused unless explicitly granted - so **refresh tokens are not available** until the client is registered with offline access. |

## Goals / Non-Goals

**Goals:**

- One provider-agnostic connect/provision pipeline, so a fifth provider is a new adapter and nothing else.
- Provisioning that is durable and resumable: it survives a closed tab, a token expiry, a provider 500, and a platform restart, and never creates a resource twice.
- No credential ever crosses into the browser, into a build log, or into a container image.
- The GitHub-built artifact - not a Railway-side rebuild - is what runs in production, as the delivery contract in `specs/build-and-deploy-pipeline`.

**Non-Goals:**

- Not designing for scale: single API process, single Postgres, no sharding, no multi-region. The bottleneck is provider rate limits per user, not our throughput.
- No abstraction over provider *semantics* - the adapter interface unifies the connect/provision lifecycle, not the meaning of a "project" across four providers.
- No custom workflow engine beyond a step table plus a Postgres-backed queue.

## Decisions

### 1. Monorepo with a Vite SPA and a Node API in one deployable

pnpm workspaces: `apps/web` (React + TanStack Router + TanStack Query + shadcn/ui, built by Vite), `apps/api` (Node + TypeScript, Hono), `packages/contract` (shared zod schemas and types for every API response), `packages/providers` (the four adapters). In production the API process also serves the built SPA assets.

*Why:* OAuth callbacks, encrypted token custody, and multi-minute orchestration all require a real server with its own lifecycle; the SPA must stay a dumb, token-free client. One deployable keeps cookie handling, CORS and CSRF trivial for the MVP.

*Alternatives:* TanStack Start / SSR fullstack - rejected because the orchestration worker's lifecycle should not be coupled to a rendering framework's. Separate frontend hosting (static CDN + API domain) - rejected for the MVP because it adds cross-origin cookie work for zero user-visible benefit; the split remains available since the SPA only talks to the API over HTTP.

### 2. GitHub OAuth App, not GitHub App

*Why:* creating a repository from a template into a *user's* account is only supported for OAuth app tokens and classic PATs; GitHub App installation tokens cannot do it, and the usual workaround (forking) cannot produce a private repository from a public template.

*Cost:* the `repo` scope is all-or-nothing across the user's repositories, which is more access than the product needs. Mitigated by disclosing exactly what will be created before the redirect (`specs/provider-connections`), encrypting the token, and offering disconnect that deletes it. Requested scopes: `repo` (create the private repo and write Actions secrets), `read:packages` (see decision 6), `read:user` (identity).

### 3. Durable step machine in Postgres, and the step table is the queue

Each sandbox owns a row per provisioning step (`github_repo`, `supabase_project`, `supabase_bucket`, `railway_service`, `railway_variables`, `cloudflare_dns`, `domain_verify`, `first_deploy`) with a state, an attempt count, a `next_attempt_at`, the provider resource reference, and the last error rendered for a human. A worker claims one runnable row at a time with `FOR UPDATE SKIP LOCKED`; the HTTP request only creates the rows.

Implemented without pg-boss, which the first draft of this decision assumed: the step table already carries state, attempt and next-attempt time, so a job queue beside it would be a second copy of the same information and a second schema to reason about. `SKIP LOCKED` gives the one property the queue was wanted for - two workers never run the same step.

*Why:* the specs demand resumability across page reloads and multi-minute provider waits (`specs/project-workspace`, `specs/supabase-storage-provisioning`). Doing this inside a request handler cannot survive a refresh; doing it in memory cannot survive a deploy. Postgres is already required for application state, so the queue adds no infrastructure.

*Alternatives:* Temporal or Inngest - correct tools, disproportionate for eight steps and one process. Redis + BullMQ - a second datastore for no gain at this size. pg-boss - see above.

### 4. Idempotency by reconciliation, because no provider offers idempotency keys

Every step follows: **claim** (row-level lock on the step) -> **look up** an existing resource by the recorded reference, or failing that by the deterministic name the platform would have used -> **create only if absent** -> **record the reference before doing anything else**. Deterministic names (`zerotomvp-<sandbox-slug>`) are what makes recovery possible when a create call succeeded but the response was lost.

*Why:* the retry semantics required by `specs/github-sandbox-provisioning`, `specs/supabase-storage-provisioning`, `specs/railway-hosting-provisioning` and `specs/cloudflare-domain-binding` are otherwise unimplementable.

### 5. Envelope-encrypted credential store, server-side only

A `provider_connections` row holds the ciphertext of access token, refresh token, and any provider secret, encrypted with AES-256-GCM under a per-connection data key, itself wrapped by a master key supplied through the environment (KMS-backed later). Decryption happens only inside the provider adapters. API responses are built from a projection type that structurally cannot contain secret fields, and a log redactor scrubs anything token-shaped.

*Why:* `specs/provider-connections` forbids exposure to the browser, logs, and error payloads; making the leak impossible by type is cheaper than reviewing every call site.

Token refresh is centralized in the adapter's request wrapper: on a 401, refresh once and replay; if the refresh fails, move the connection to `needs_reconnect`, pause every step that depends on it, and surface the reconnect prompt. Railway's one-hour access tokens make this the common path, not an edge case. A provider that issues no refresh token at all (Cloudflare, unless its client is registered with offline access) degrades to the same `needs_reconnect` path, which is why domain verification must survive being interrupted and resumed rather than assuming a live credential.

### 6. Delivery: the hosting provider builds the repository, and the repository is public

Push to the sandbox repository -> Railway, connected to that repository, builds it from the
repository's own `Dockerfile` and deploys. GitHub Actions runs a build check in parallel so a
broken commit is visible in a minute rather than in hosting logs. Nothing is published to a
registry, and the repository holds no credential of any kind.

*How the first three designs died* (each verified against the live API on 2026-08-29, recorded in
`docs/providers.md`):

1. **Private image in GHCR, pulled by Railway.** Refused: `registryCredentials` is a Pro-plan
   feature, and a sandbox on Hobby - the plan most users will have - cannot pull a private image.
2. **Public image in GHCR.** Possible, but package visibility can only be changed in GitHub's web
   UI; there is no REST endpoint. That is a manual click per sandbox, and it makes the built image
   of private code public - a worse privacy trade than the one below, for more friction.
3. **A Railway project token written into the repository, deploying with `railway up`.** Refused:
   `projectTokenCreate` answers 403 to an OAuth token. Railway does not let a third-party app mint
   long-lived credentials, which is a sound rule we should not want around.

What remains is the hosting provider reading the repository itself. Railway will do that for a
**public** repository with no further setup, and for a private one only after the user separately
links their Railway account to GitHub. The MVP therefore creates the sandbox repository public and
says so before the user authorizes anything.

*Cost, stated plainly:* the user's sandbox code is public. That is acceptable for a sandbox whose
whole content is generated from a public template, and it is disclosed up front; it would not be
acceptable for a product that positioned itself as a private workspace. The escape hatch exists and
is documented in the template: make the repository private and link GitHub inside Railway.

*One thing the connection does not buy:* Railway learns about pushes through its GitHub App,
which a public-repo connection does not install, so the link is read-only and a push alone deploys
nothing (verified 2026-08-29). The platform therefore watches the sandbox's default branch - access
it already has - and asks Railway to deploy the new commit by name with `serviceInstanceDeployV2`.
The alternative was to put a deploy credential back in the repository so it could announce itself,
which would give up the property that makes a public sandbox repository safe.

*What this buys:* no credential in the repository at all, no registry to operate, no manual step,
and it works on every Railway plan.

### 7. Live status by polling, not sockets

The project page uses TanStack Query with an interval that is short while any step is in progress and stops when everything is terminal.

*Why:* satisfies "updates without a manual reload" with no connection state to manage in a single-process API. SSE is a drop-in upgrade later; the API returns the same projection either way.

### 8. Supabase credentials are pushed, never shown

Bucket creation does not go through the Management API - that API lists buckets but refuses `POST` - so the step reads the project's secret key from `GET /v1/projects/{ref}/api-keys` (verified 2026-08-28) and creates the bucket against the project's own Storage API. The same read supplies the variables below.

The Supabase step stores the project keys encrypted and hands them to Railway as service variables (`SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`). If Railway does not exist yet, the values wait in the platform and the Railway step writes them - which is why `specs/project-workspace` allows storage before hosting but defers injection.

### 9. Cloudflare record written non-destructively, DNS-only first

The hostname is registered on Railway first so the DNS target comes from the provider rather than from a constant. The record is created unproxied so that Railway's ownership verification and certificate issuance are not intercepted; an existing conflicting record is never overwritten without explicit confirmation, per `specs/cloudflare-domain-binding`.

## Risks / Trade-offs

- **GitHub `repo` scope is broader than the product needs** -> disclose precisely what will be created before redirect, encrypt at rest, never expose to the client, make disconnect a real deletion. Revisit if GitHub ever supports template generation for App user tokens.
- **The sandbox repository is public** -> disclosed before the first authorization, and the template says why and how to change it. The platform puts no secret in the repository, so being public exposes no credential; storage keys live in the hosting service's variables, never in the repository or the image.
- **Provider capability is plan-dependent and undocumented until you try it** -> three delivery designs died on refusals no documentation mentioned. Anything a provider must do for the product is probed against the live API before it is written into a spec, and the answers are kept in `docs/providers.md`.
- **Cloudflare OAuth clients start private to the owning account** -> until the client domain is verified (TXT record, polled for up to two days) and the client is switched to public, only members of the zerotomvp Cloudflare account can authorize it; every other user would see the consent page fail. GitHub, Supabase and Railway have no equivalent gate. Start the TXT verification as soon as the client exists, and note that going public is irreversible, so the client's name, domain and scopes must be settled first. Until it lands, the Cloudflare card must state that domain binding is limited to the owner's account.
- **Railway has no free tier** -> a user who reaches the hosting step without billing hits a hard wall. Disclose the cost at workspace selection, not after the repository has been created.
- **Supabase project creation is slow and quota limited** -> model it as a long-running step with a visible timeout state rather than a spinner that lies; a timeout must resume polling the same project, never create a second one.
- **Four providers, four rate limit regimes** -> all provider calls go through one client wrapper with per-provider, per-user token buckets, honoring `Retry-After` and GitHub's reset headers; step retries use capped exponential backoff with jitter.
- **A half-provisioned sandbox is the normal state, not an error** -> the workspace UI is designed around partial completion, and no step assumes a later step exists.
- **Rendering provider errors risks leaking credential material** -> errors are mapped into a small set of user-facing causes with a redactor applied before storage, and the raw payload goes only to operator logs.
- **Deploy webhook is an unauthenticated-by-default public endpoint** -> the repository-scoped secret is compared in constant time, bound to one sandbox, rotated on reconnect, and rate limited per sandbox.

## Migration Plan

Greenfield, so "migration" is bring-up order:

1. Register the four OAuth applications with `https://zerotomvp.xyz/api/auth/<provider>/callback` redirect URIs; start Cloudflare's domain verification immediately since it gates public availability.
2. Ship the platform behind the GitHub step only (landing + auth + repo generation + workspace showing three not-yet-available cards). This is independently useful and exercises the connection scheme end to end.
3. Publish the template repository and prove the Actions build and GHCR publish with a manually created Railway service before wiring the platform to Railway.
4. Enable Supabase, then Railway, then Cloudflare cards, each behind a per-provider feature flag so a broken provider integration is a toggle, not a rollback.
5. Rollback strategy: feature flags disable a provider card; provisioned user resources are untouched by a platform rollback because they live in the user's accounts, and step rows are additive, so redeploying an older API version leaves unknown steps simply unclaimed.

## Open Questions

- Which Railway redeploy mutation the deploy webhook should call - `serviceInstanceRedeploy`, `serviceInstanceDeployV2` or `deploymentRedeploy` - and whether it can pin an image digest directly. The rest of the hosting mutations are pinned in `docs/providers.md` from schema introspection.
- Which Supabase region to default to for a user with no signal - defer until there is usage data.
