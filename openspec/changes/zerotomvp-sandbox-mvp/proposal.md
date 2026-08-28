## Why

Getting from "I have an idea" to "there is a URL people can open" costs a solo founder a day of account wiring: create a repo, pick a storage backend, buy hosting, point DNS, then glue credentials between all four. The building blocks are commodity; the wiring is the friction.

zerotomvp.xyz removes the wiring. One button creates a sandbox in the user's **own** provider accounts, so the user keeps ownership of the repo, the data, the hosting bill and the domain, and can walk away from the platform without losing anything.

This is buildable now because the last missing piece landed: all four providers expose a third-party OAuth flow (Cloudflare shipped self-managed OAuth clients in June 2026), so every provider can be wired through one consistent "connect" scheme instead of asking users to paste long-lived API tokens.

## What Changes

- **Public landing** at zerotomvp.xyz with a single `Create sandbox` call to action and nothing else to decide.
- **GitHub as identity and first connection**: clicking `Create sandbox` starts a GitHub OAuth authorization that both signs the user into the platform and grants repo access. On return, the platform generates a repository in the user's GitHub account from the zerotomvp sandbox template (for this MVP the template is a single static HTML page plus the delivery workflow).
- **Project workspace** (personal cabinet): after provisioning the user lands on a project page showing four connection cards - GitHub (already connected), Supabase storage, Railway hosting, Cloudflare domain - each with live status, the provisioned resource, and a way to retry or disconnect.
- **One unified connection scheme for every provider**: connect (OAuth authorize + consent) -> choose target (org / workspace / account / zone) -> provision -> show result. GitHub, Supabase, Railway and Cloudflare all use this scheme; nothing about a provider leaks into the shape of the flow.
- **Provisioning is orchestrated, resumable and idempotent**: each provider step runs as a tracked job with an explicit state, survives a browser refresh, can be retried after a provider error, and never creates a duplicate resource on retry.
- **Delivery pipeline**: the generated repo builds itself on GitHub Actions, publishes a container image to GHCR, and triggers a Railway redeploy of that image. The platform writes the GitHub repository secrets and the Railway service variables that make this work.
- **Storage wiring**: the Supabase step creates a project and a storage bucket in the user's Supabase organization and injects the resulting project URL and keys into the Railway service, so the deployed app can reach the bucket without the user copying anything.
- **Domain wiring**: the Cloudflare step registers the custom domain on the Railway service and creates the matching DNS record in the user's selected Cloudflare zone, then reports when the domain serves the app over HTTPS.
- **Credential handling**: provider tokens are stored encrypted, refreshed automatically where the provider issues refresh tokens, re-requested when a refresh fails, and destroyed on disconnect.

No **BREAKING** changes: this is a greenfield product with no existing users or specs.

## Non-goals

- Not a hosting provider: the platform never runs user code on its own infrastructure, and it does not proxy user traffic.
- No payments in this change: the user pays Railway, Supabase and Cloudflare directly on their own accounts. The platform does not resell, meter, or take a cut.
- No alternative providers (Vercel, Netlify, AWS, Neon...) and no provider choice UI - the four providers are fixed for the MVP.
- No code generation, AI assistance, or template gallery: exactly one template, deliberately trivial, to prove the pipeline end to end.
- No team accounts, sharing, or roles - one user owns one sandbox.
- No custom TLS certificate management beyond what Railway issues automatically.
- No sandbox teardown automation beyond disconnecting the platform's own access.

## Capabilities

### New Capabilities

- `platform-auth`: signing into zerotomvp.xyz with GitHub, session lifetime, account identity, and sign-out.
- `provider-connections`: the provider-agnostic connect scheme shared by all four providers - authorization, consent scopes, token storage and refresh, connection status, reconnect and disconnect.
- `github-sandbox-provisioning`: creating the sandbox repository in the user's GitHub account from the template, naming and collision rules, and the repo-side configuration the pipeline needs.
- `project-workspace`: the project page - what the four connection cards show, how provisioning progress and failures are surfaced, and what the user can act on.
- `supabase-storage-provisioning`: creating a Supabase project and storage bucket in the user's chosen organization and exposing the resulting connection material to the sandbox.
- `railway-hosting-provisioning`: creating the Railway project, environment and service in the user's chosen workspace, configuring it to run the sandbox image, and reporting the deployment state.
- `cloudflare-domain-binding`: binding a domain from the user's Cloudflare zone to the Railway service, including DNS record creation and verification of the live HTTPS endpoint.
- `build-and-deploy-pipeline`: the end-to-end contract that a push to the sandbox repo produces an image and a running deployment reachable at the bound domain with working storage access.

### Modified Capabilities

None - there are no existing specs in this project.

## Impact

- **New code**: a Vite + React + TanStack + shadcn/ui web app (landing, auth callback, project workspace), a Node/TypeScript API (OAuth callbacks, provider clients, provisioning orchestration), and a PostgreSQL schema (users, sandboxes, provider connections, provisioning jobs) with Drizzle.
- **New repository**: the public sandbox template repo owned by the zerotomvp GitHub org, containing the placeholder HTML page, a Dockerfile, and the build-and-deploy workflow.
- **External registrations required before this ships**: a GitHub OAuth App, a Supabase OAuth integration, a Railway OAuth app, and a Cloudflare OAuth client - each with redirect URIs on zerotomvp.xyz and a reviewed scope list.
- **Secrets and compliance surface**: the platform becomes a custodian of four sets of user OAuth tokens plus Supabase service keys, which raises encryption-at-rest, key rotation, and audit-logging requirements that did not previously exist.
- **External constraints inherited by the product**: Railway has no free tier, so the user must have billing set up on their Railway workspace; Supabase caps free-tier projects per organization and provisions projects asynchronously; GitHub's create-from-template endpoint accepts OAuth app tokens rather than GitHub App installation tokens; provider rate limits are per user and per scope.
- **Operational impact**: provider outages and slow async provisioning become user-visible states the product must model, not error pages.
