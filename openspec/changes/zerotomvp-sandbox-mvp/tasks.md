## 1. Provider access and spikes

- [x] 1.1 Register the GitHub OAuth App with scopes `repo`, `read:packages`, `read:user` and the callback on zerotomvp.xyz; verify by completing an authorization by hand and receiving a code at the callback URL
- [x] 1.2 Spike: confirm GHCR accepts a GitHub OAuth app access token as a registry password (`docker login ghcr.io`); record the answer in design.md Open Questions and, if it fails, switch decision 6 to the public-image fallback
- [x] 1.3 Register the Supabase OAuth integration and verify a manual authorization returns tokens that can call `GET /v1/organizations`
- [x] 1.4 Register the Railway OAuth app with `offline_access` and verify a manual authorization returns a refresh token and that the access token can query `me` on `https://backboard.railway.com/graphql/v2`
- [x] 1.5 Introspect the Railway GraphQL schema and write down the exact mutations and argument shapes for project, service-from-image, variables, service domain, custom domain and redeploy; verify each by running it once against a scratch workspace
- [x] 1.6 Register the Cloudflare OAuth client (confidential, zone read + DNS edit) and verify a manual authorization can list zones and create a test DNS record
- [ ] 1.8 Publish the Cloudflare client so users outside the owning account can authorize it: add the `cloudflare_oauth_client_publisher=` TXT record on zerotomvp.xyz, wait for verification (Cloudflare polls up to two days), then switch visibility to public; verify by authorizing from a Cloudflare account that is not a member of the owning account, and settle name, domain and scopes first because the switch is permanent
- [x] 1.7 Create a bucket in a scratch project with the secret key read from `GET /v1/projects/{ref}/api-keys` against the project's Storage API, confirming the last hop of the credential chain (the Management API itself refuses POST on buckets)

## 2. Repository and toolchain

- [x] 2.1 Set up the pnpm workspace with `apps/web`, `apps/api`, `packages/contract`, `packages/providers`; verify `pnpm -r build` succeeds
- [x] 2.2 Scaffold `apps/web` with Vite, React, TanStack Router, TanStack Query and shadcn/ui; verify the dev server renders a routed placeholder page
- [x] 2.3 Scaffold `apps/api` with Hono on @hono/node-server, typed config loading that fails fast on missing secrets, and static serving of the built SPA in production; verify a production build serves the SPA and `/api/health`
- [x] 2.4 Add lint, format, typecheck and test tooling plus a CI workflow; verify CI fails on a deliberately broken type and passes once reverted
- [x] 2.5 Add local Postgres via compose and Drizzle migrations wiring; verify `pnpm db:migrate` runs against a clean database

## 3. Data model and credential custody

- [x] 3.1 Define the schema for `users`, `sessions`, `sandboxes`, `provider_connections`, `provisioning_steps`, `deploy_events` and `audit_log`; verify migrations apply on a clean database and re-running them is a no-op
- [x] 3.2 Implement envelope encryption (per-connection data key under an env-supplied master key) with unit tests covering encrypt/decrypt round trip and tamper detection
- [x] 3.3 Implement the log redactor and the secret-free API projection types; verify with a test asserting no token-shaped value can appear in a serialized connection response or in log output
- [x] 3.4 Implement audit logging for connect, reconnect, disconnect, and every provisioning state change; verify entries are written for a scripted connect-then-disconnect cycle

## 4. Provider connection framework

- [x] 4.1 Define the `ProviderAdapter` interface (authorize URL, code exchange, refresh, list targets, provision step, revoke) in `packages/providers`; verify all four adapters compile against it with stub implementations
- [x] 4.2 Implement the shared OAuth start endpoint with single-use state bound to the session plus PKCE where supported; verify tests for reused, unknown, expired and cross-session state values all reject the callback
- [x] 4.3 Implement the shared callback endpoint and the connection state machine (`not_connected`, `connecting`, `connected`, `needs_reconnect`, `disconnected`); verify transition tests including the connecting timeout
- [x] 4.4 Implement the token-refresh request wrapper: refresh on 401 and replay once, mark `needs_reconnect` on refresh failure and pause dependent steps; verify with a fake provider that expires tokens mid-call
- [x] 4.5 Implement per-provider, per-user rate limiting honoring `Retry-After` and GitHub reset headers; verify a test that a burst is spaced rather than rejected
- [x] 4.6 Implement disconnect (delete credentials, stop calls, keep resource references visible) and reconnect-account-mismatch refusal; verify both with tests asserting provisioned resource rows survive disconnect
- [x] 4.7 Implement the consent preview payload listing what will be created per provider; verify the project page shows it before any redirect

## 5. Platform authentication

- [x] 5.1 Implement GitHub sign-in on top of the connection framework, keyed by immutable GitHub user id; verify tests for first sign-in, returning user, and returning user after a login rename
- [x] 5.2 Implement session issue, expiry and sign-out with an http-only cookie; verify tests that page scripts cannot read it and that sign-out invalidates server-side
- [x] 5.3 Build the landing page with `Create sandbox` as the only action and its authenticated redirect to the existing sandbox; verify by clicking through both anonymous and returning-user paths
- [x] 5.4 Implement authorization failure handling (denied, bad state, provider unavailable) with retry; verify each path returns to the landing page with the right message and creates no account

## 6. Orchestration engine

- [x] 6.1 Implement the step table and step graph with dependencies (`railway_service` after `github_repo`, `cloudflare_dns` after `railway_service`); verify a test that a step with unmet prerequisites is not claimable
- [x] 6.2 Wire pg-boss workers to execute claimable steps with row-level locking; verify a concurrency test that two workers never run the same step twice
- [x] 6.3 Implement the reconcile-then-create idempotency helper using deterministic resource names; verify a test where the create call succeeds but the response is lost and the retry adopts the existing resource
- [x] 6.4 Implement retry policy with capped exponential backoff and jitter, plus terminal-vs-retryable error classification; verify tests for a rate-limit error, a quota error and a platform error
- [x] 6.5 Implement the error mapper turning provider failures into user-facing cause, blame and remedy; verify a table-driven test over recorded provider error payloads
- [x] 6.6 Expose the sandbox status projection endpoint used by the workspace; verify its response shape against `packages/contract` schemas

## 7. Sandbox template repository

- [x] 7.1 Create the public template repository with the placeholder page and a `/health/storage` endpoint reporting storage configuration and bucket reachability; verify it runs locally with and without storage variables
- [x] 7.2 Add the container build definition honoring the injected port; verify the image builds and serves the page locally
- [x] 7.3 Add the delivery workflow: build, push `sha-<commit>` and `latest` to GHCR, then call the platform deploy webhook with the digest, skipping the deploy call cleanly when the webhook secret is absent; verify by running it in a scratch repo
- [x] 7.4 Verify no credential appears in workflow logs or image layers by inspecting a completed run and running an image history check

## 8. GitHub sandbox provisioning

- [x] 8.1 Implement repository generation from the template into the user's account with private visibility; verify against a real test account that the repo appears with template contents
- [x] 8.2 Implement deterministic naming with collision suffixing; verify tests for free name, name taken by an unrelated repo, and repeated provisioning
- [x] 8.3 Implement Actions enablement and repository secret and variable writing, including update-in-place after later steps; verify secrets exist via the API and are never read back
- [x] 8.4 Implement GitHub failure states (missing scope, rate limit with automatic retry after reset, template unavailable); verify each with a mocked API and one live rate-limit simulation
- [x] 8.5 Verify end to end that a fresh sign-in produces a repository and a sandbox record with owner, name, id, default branch and URL

## 9. Project workspace

- [x] 9.1 Build the project page with the four provider cards, their states, resources and single available action; verify against a seeded sandbox in each state
- [x] 9.2 Implement prerequisite explanations instead of silently disabled cards; verify the domain-before-hosting and storage-before-hosting messages
- [x] 9.3 Implement live status via interval polling that stops when all steps are terminal; verify a running step updates without reload and polling ceases afterwards
- [x] 9.4 Implement failure display with blame, remedy, retry, and an operator reference for platform failures; verify with injected failures of each class
- [x] 9.5 Implement the live result view (primary URL, backing resources, pending-domain variant); verify both the fully-wired and domain-pending states

## 10. Supabase storage provisioning

- [x] 10.1 Implement organization listing and selection including the single-org and no-org cases; verify against a test Supabase account
- [x] 10.2 Implement project creation with a generated, never-displayed database password and recorded project reference; verify the project appears in the chosen organization and the password is stored encrypted
- [x] 10.3 Implement healthy-state polling with a visible in-progress state and a timeout that resumes on retry; verify a retry after a forced timeout does not create a second project
- [x] 10.4 Implement bucket creation treating an existing bucket as success; verify by running the step twice
- [x] 10.5 Implement credential storage and hand-off to Railway, deferring injection when hosting does not exist yet; verify variables appear on the service in both orderings of the two steps
- [x] 10.6 Implement quota and revoked-authorization handling; verify the free-project-limit message and that a revoked token pauses rather than fails the step

## 11. Railway hosting provisioning

- [x] 11.1 Implement workspace listing, selection and the billing disclosure; verify the disclosure appears before any resource is created
- [x] 11.2 Implement project, environment and service creation with recorded identifiers and reuse on retry; verify a retry after partial failure creates nothing extra
- [x] 11.3 Configure the service to deploy the sandbox image from GHCR with registry credentials per the decision resolved in 1.2; verify Railway can pull a private image published by the template workflow
- [x] 11.4 Implement service variable management including port and Supabase values, with update-in-place plus redeploy; verify a variable change redeploys without recreating the service
- [x] 11.5 Implement deployment state reporting (building, deploying, running, crashed, failed) with a logs link; verify each state renders correctly, including a deliberately crashing image
- [x] 11.6 Ensure a Railway-provided public domain exists at service creation; verify the temporary URL is shown and reachable before any custom domain

## 12. Delivery pipeline wiring

- [x] 12.1 Poll the hosting provider for the sandbox's current deployment and record deploy events; verify a build, a success and a crash each produce one event with the commit they belong to
- [x] 12.2 Surface deployment state on the project page with a link to the provider's logs; verify a failing deployment shows without the previously running version being replaced
- [x] 12.3 Report the repository's own build check alongside the deployment; verify a broken commit is visible on the project page before the hosting build finishes
- [x] 12.5 Watch the sandbox's default branch and ask hosting to deploy a new commit, since a repository connected without the provider's GitHub App is read-only and never deploys on push; verify a pushed change reaches the live address
- [x] 12.4 Re-apply the repository connection when a service is found pointing elsewhere; verify a service manually repointed is corrected on the next run

## 13. Cloudflare domain binding

- [x] 13.1 Implement zone listing, hostname proposal and the no-zones case; verify against a test Cloudflare account
- [x] 13.2 Implement custom domain registration on Railway and capture of the returned DNS target, including the already-bound conflict; verify both paths
- [x] 13.3 Implement non-destructive DNS record creation: create when absent, treat a correct record as done, require confirmation to replace a conflicting one; verify all three with a test zone
- [ ] 13.4 Implement verification of resolution, provider verification and HTTPS response, with a pending state, a timeout state and automatic re-checking; verify against a real domain
- [x] 13.5 Implement rebinding to a different hostname leaving the old record intact; verify the previous record still exists afterwards

## 14. End-to-end verification and launch readiness

- [x] 14.7 Rename the `paused_needs_reconnect` step state: a step paused because the user must look at their provider is not a reconnect, and the domain timeout lands in exactly that state today; verify the project page and the API contract both say what is actually wrong

- [x] 14.8 Rebuild a sandbox from the providers alone with one command, keeping only the user's connections and chosen targets; verify every resource is adopted rather than recreated
- [ ] 14.1 Run the full acceptance path on real accounts: sign in, repo created, storage created, hosting created, domain bound, then confirm the bound domain serves the template page over HTTPS and `/health/storage` reports the bucket reachable
- [x] 14.2 Verify the content-change path: edit the page, push, and confirm the change is served at the bound domain with no manual step
- [x] 14.3 Verify resumability by killing the API mid-provisioning and confirming every step resumes and completes with no duplicate resources in any provider account
- [x] 14.4 Verify credential hygiene end to end: no secrets in API responses, workflow logs, image layers, or platform logs
- [x] 14.5 Add per-provider feature flags and confirm disabling a provider degrades its card without affecting the others
- [ ] 14.6 Confirm Cloudflare OAuth app domain verification and public availability, or ship with the Cloudflare card carrying the limited-availability notice
