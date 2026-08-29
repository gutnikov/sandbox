# Provider API notes

Facts verified against the real APIs, not read off a blog post. Date of verification in each
section. Design rationale lives in `openspec/changes/zerotomvp-sandbox-mvp/design.md`; this file
is the lookup table while implementing the adapters.

## GitHub (verified 2026-08-28)

- App type: **OAuth App** (classic). GitHub App installation tokens cannot create a repository
  owned by a user, and forking a public template cannot produce a private repo.
- Authorize `https://github.com/login/oauth/authorize`, token `https://github.com/login/oauth/access_token`
  (send `Accept: application/json`, client secret in the body). No PKCE.
- Scopes granted in the probe: `repo, read:packages, read:user`.
- **Tokens expire.** An app created now has expiring user authorization on by default: the probe
  received `expires_in: 28800` (8 h), `refresh_token_expires_in: 15897600` (~184 days), and the
  refresh grant **rotates the refresh token** - the response's new refresh token must be stored or
  the connection is lost at the next renewal. Verified by running the refresh grant against the
  live endpoint. Older apps without that setting return no expiry and no refresh token, so both
  shapes have to be handled.
- The `workflow` scope is only needed to edit a workflow file; see below.
- One OAuth App carries exactly one callback URL, so dev and prod need separate apps.
- **The platform does not need the `workflow` scope.** Generating a repository from a template
  copies `.github/workflows/*` server-side, so the sandbox gets its pipeline without the platform
  ever writing a workflow file. Editing one over git or the API is refused without that scope
  (`refusing to allow an OAuth App to create or update workflow ... without 'workflow' scope`),
  which only matters when maintaining the template itself. Keep it out of the requested scopes:
  it would let the platform change what runs in every user's CI.

### GHCR as a registry credential

The user's OAuth access token works as a GHCR password, which is what lets Railway pull the
sandbox's private image (design decision 6):

| check                                                                      | result                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------- |
| `docker login ghcr.io -u <login> --password-stdin`                         | Login Succeeded                                   |
| `GET /user/packages?package_type=container`                                | 200                                               |
| `GET /v2/<owner>/<pkg>/tags/list` with a pull-scoped token derived from it | 200, tags returned, package `visibility: private` |
| same call anonymously                                                      | 403 `DENIED`                                      |

## Railway (verified 2026-08-28)

- OIDC discovery: `https://backboard.railway.com/oauth/.well-known/openid-configuration`.
- Authorize `/oauth/auth`, token `/oauth/token`, userinfo `/oauth/me`, all on
  `https://backboard.railway.com`. PKCE S256 supported; `client_secret_basic` accepted.
- Scopes supported: `openid email profile offline_access workspace:admin workspace:member
workspace:viewer project:admin project:member project:viewer notifications ssh_keys`.
- Probe with `openid offline_access workspace:admin` returned scope `openid workspace:admin`,
  a refresh token, and `expires_in: 3600`. `/oauth/me` returns only `sub` unless `profile`/`email`
  are requested.
- GraphQL: single endpoint `https://backboard.railway.com/graphql/v2`, 145 root queries and
  232 mutations reachable with the OAuth token. Rate limits by plan: Hobby 1000 req/h and 10 req/s.
- **What an OAuth token may not do** (verified 2026-08-29, `workspace:admin` + `profile`):
  - `registryCredentials` on `serviceCreate` -> 400 _"Private registry credentials can only be set
    for Pro users"_. Pulling a private image is a paid feature, so a Hobby sandbox cannot run one.
  - `projectTokenCreate` -> 403 _Not Authorized_. A third-party app cannot mint long-lived Railway
    credentials, so the platform cannot hand a deploy token to the user's repository.
  - `githubRepos`, `githubIsRepoNameAvailable` -> 403 _Not Authorized_.
  - `serviceConnect` with a repo -> 400 _"User does not have access to the repo"_ until the user
    connects GitHub inside Railway.
  - `serviceConnect` with a **public** repository -> works with no further setup. This is what the
    delivery design ended up standing on.
    What does work: `projectCreate`, `serviceCreate` (sourceless), `serviceConnect` (public repo),
    `serviceDomainCreate`, `variableCollectionUpsert`, `serviceInstanceRedeploy`.
- **Set `PORT` yourself.** Railway injects its own `PORT` (8080 was observed), while the public
  domain routes to the `targetPort` given at `serviceDomainCreate`. Leave them to chance and the
  domain answers 502 while the container is healthy. The hosting step upserts `PORT` to the same
  value it routes to.
- **Listing workspaces requires the `profile` scope.** The only path to the workspace list is
  `me { workspaces }`, and with `openid offline_access workspace:admin` alone every one of `me`,
  `projects` and `externalWorkspaces` answers `Not Authorized`; `workspace(workspaceId)` needs an
  id we would not have yet. Adding `profile email` to the request makes `me` readable and gives the
  connection a real label instead of a placeholder. Introspection works regardless of scope, which
  makes a scope problem look like a schema problem if you only test with introspection.

Mutations and input shapes needed by the hosting steps (`!` marks required):

| operation                    | mutation                                                                   | input                                                                                                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| create project               | `projectCreate`                                                            | `ProjectCreateInput`: `name`, `workspaceId`, `defaultEnvironmentName`, `description`, `isPublic`, `repo`, `runtime`, `prDeploys`, `isMonorepo`                                                           |
| create service from an image | `serviceCreate`                                                            | `ServiceCreateInput`: `projectId!`, `environmentId`, `name`, `source` (`ServiceSourceInput`: `image` or `repo`), `registryCredentials`, `variables`, `branch`, `icon`, `templateId`, `templateServiceId` |
| set variables                | `variableCollectionUpsert`                                                 | `VariableCollectionUpsertInput`: `projectId!`, `environmentId!`, `variables!`, `serviceId`, `replace`, `skipDeploys`                                                                                     |
| temporary public URL         | `serviceDomainCreate`                                                      | `ServiceDomainCreateInput`: `serviceId!`, `environmentId!`, `targetPort`                                                                                                                                 |
| bind custom domain           | `customDomainCreate`                                                       | `CustomDomainCreateInput`: `domain!`, `projectId!`, `environmentId!`, `serviceId!`, `targetPort`                                                                                                         |
| redeploy                     | `serviceInstanceRedeploy`, `serviceInstanceDeployV2`, `deploymentRedeploy` | to be pinned when the deploy webhook is built                                                                                                                                                            |

`ServiceCreateInput` taking both `source.image` and `registryCredentials` is what makes the
"GitHub Actions builds, Railway runs the image" pipeline work without Railway touching the repo.

## Supabase (verified 2026-08-28)

- Authorize `https://api.supabase.com/v1/oauth/authorize`, token `POST https://api.supabase.com/v1/oauth/token`
  with `client_secret_basic` and PKCE.
- Scopes are fixed on the OAuth app at registration and are **not** sent in the authorize request;
  the token response reports no `scope` at all. A missing scope surfaces only when an endpoint is
  called: `{"message": "OAuth token missing required scopes (projects_read) for GET /v1/projects"}`.
- Scopes the sandbox flow needs, by resource: **Organizations** read (list orgs), **Projects**
  read + write (create the project, poll until healthy), **Secrets** read (project API keys),
  **Storage** read + write (buckets). No single scope covers them.
- Scopes can be edited after the app is created, but every existing user must re-authorize.
- Access token lives **86400 s** (24 h) and a refresh token is issued - far more forgiving than
  Railway's hour.
- `GET /v1/projects/{ref}/api-keys` returns both the legacy pair (`anon`, `service_role`) and the
  current pair (`publishable`, `secret`), so the platform can hand the sandbox its storage
  credentials without the user copying anything.
- **Use the legacy key pair for the project's own APIs.** `api-keys` returns four: `anon` and
  `service_role` (JWTs, marked `legacy`) and `publishable` / `secret` (opaque `sb_*`). The project's
  Storage API rejects the opaque secret with `403 Invalid Compact JWS`; the `service_role` JWT
  works. Creating a project also requires exactly one of `region` or `region_selection`, despite
  `region` being marked deprecated.
- **Buckets: read yes, write no.** `GET /v1/projects/{ref}/storage/buckets` answers 200, but `POST`
  to the same path is 404 `Cannot POST`. Bucket creation goes to the project's own Storage API
  (`https://{ref}.supabase.co/storage/v1/bucket`) authenticated with the secret key read above.
- Project creation is asynchronous; the project must report `ACTIVE_HEALTHY` before it is usable.

## Cloudflare (verified 2026-08-28, partial)

- Discovery: `https://dash.cloudflare.com/.well-known/openid-configuration`.
- Authorize `/oauth2/auth`, token `/oauth2/token`, userinfo `/oauth2/userinfo`, revoke `/oauth2/revoke`,
  all on `https://dash.cloudflare.com`. PKCE S256, `client_secret_basic`.
- Discovery advertises only `openid offline_access offline`, which is misleading: a client may
  request **only** the scopes it was registered with, and the resource scopes are named after the
  dashboard checkboxes with `Read` -> `.read` and `Edit` -> `.write`. Probed by hand against the
  authorize endpoint (an invalid scope is refused before consent, so no browser is needed):

  | scope                                                            | result                                           |
  | ---------------------------------------------------------------- | ------------------------------------------------ |
  | `zone.read`, `dns.read`, `dns.write`                             | accepted - this is the working set               |
  | `zone.write`                                                     | refused: Zone Edit was not granted to the client |
  | `openid`, `offline_access`                                       | refused: the client was not registered with them |
  | `dns.edit`, `dns_records.edit`, `com.cloudflare.*`, `#zone:read` | not the naming Cloudflare uses                   |

  Watch out when probing: `state` shorter than 8 characters fails with a state error _before_ the
  scope is validated, which reads like a scope rejection.

- `offline_access` is not in the dashboard's scope picker at all - it comes from the client's own
  configuration on the first wizard step. Once enabled there, the working request is
  `zone.read dns.read dns.write offline_access`.
- OAuth clients are editable after creation (name, scopes, grant types); only the verified publisher
  domain and the switch to public visibility are permanent.
- One `DNS: Edit` checkbox expands into two scopes (`dns.write` and `dns.read`), so the client
  carries three scopes for two checked rows.
- Clients are private until the publisher domain is verified by TXT record; going public is permanent.
- A zone may carry a wildcard record, so an unrelated server can answer 200 on a hostname the
  sandbox does not own yet. Liveness is therefore never proof of binding - ask the hosting
  provider whether it considers the hostname verified.
- Probe with `zone.read dns.read dns.write offline_access`: all four granted, refresh token issued,
  `expires_in: 3600`, `token_type: bearer`, and `GET /client/v4/zones` returns the account's zones.
- Gotcha unrelated to OAuth: the consent form itself is behind Cloudflare's own bot protection. In a
  browser with strict tracking protection or an ad blocker, `GET /oauth/consent-form/api/consent`
  answers 403 with the "Just a moment..." interstitial and the page shows only
  "Application authorization failed". Retrying in a clean browser profile works.
