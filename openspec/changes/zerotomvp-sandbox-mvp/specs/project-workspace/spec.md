## Purpose

The project page where the user watches a sandbox come to life: four provider cards in one place, honest progress and failure states, and the live URL when everything is wired.

## ADDED Requirements

### Requirement: The project page presents the four providers as one checklist
The project page SHALL show one card per provider - GitHub, Supabase storage, Railway hosting, Cloudflare domain - each with its connection state, the resource it produced, and the single action currently available on it.

#### Scenario: Page after GitHub provisioning
- **WHEN** a user lands on the project page right after the sandbox repository is created
- **THEN** the GitHub card shows the repository name with a link to it on GitHub
- **AND** the Supabase, Railway and Cloudflare cards each offer `Connect`

#### Scenario: Card shows its provisioned resource
- **WHEN** a provider step has completed
- **THEN** its card names the created resource and links to it in the provider's own dashboard

### Requirement: Step order reflects real dependencies and nothing more
The page SHALL allow the user to start any step whose prerequisites are met, and SHALL explain, rather than silently disable, a step that is not yet available. Railway hosting requires the GitHub repository; Cloudflare domain binding requires the Railway service; Supabase storage has no prerequisite, but injecting its credentials into the running app requires Railway.

#### Scenario: Domain step before hosting exists
- **WHEN** a user opens the Cloudflare card before Railway hosting is provisioned
- **THEN** the card explains that hosting must exist first because the domain points at it
- **AND** the Railway card is offered as the next step

#### Scenario: Storage connected before hosting
- **WHEN** a user completes the Supabase step while Railway is not yet provisioned
- **THEN** the Supabase card shows the bucket as created
- **AND** states that its credentials will be handed to the app when hosting is provisioned
- **AND** the credentials are injected automatically once the Railway step completes

### Requirement: Progress is live and survives leaving the page
Provisioning progress SHALL be persisted server-side and reflected on the project page without the user keeping the tab open, so that reloading or returning later shows the true current state.

#### Scenario: Reload during provisioning
- **WHEN** a user reloads the page while a provider step is running
- **THEN** the page shows that step still running with its progress so far
- **AND** the step continues unaffected

#### Scenario: Returning after closing the browser
- **WHEN** a user returns hours after starting a long-running step
- **THEN** the page shows the step's final state, whether it succeeded or failed

#### Scenario: Step completes while the page is open
- **WHEN** a running step changes state
- **THEN** the card updates without a manual reload

### Requirement: Failures are explained and retryable
A failed step SHALL show what failed, whose fault it is - the user's provider account, the provider's availability, or the platform - and what to do next, with a retry that resumes rather than restarts provisioning.

#### Scenario: Provider quota exceeded
- **WHEN** a step fails because the user's provider account is out of quota
- **THEN** the card states the quota that was hit and what the user must change on that provider
- **AND** offers a retry

#### Scenario: Retry resumes
- **WHEN** a user retries a failed step
- **THEN** already-created resources are reused
- **AND** provisioning continues from the failed operation

#### Scenario: Platform-side failure
- **WHEN** a step fails for a reason inside the platform
- **THEN** the card says the platform failed and that no action is needed from the user beyond retrying
- **AND** the incident is recorded for operators with a reference the user can quote

### Requirement: The page states plainly when the sandbox is live
When the deployment is running and the bound domain serves it, the page SHALL present the live URL as the primary result and confirm that storage access is wired.

#### Scenario: Everything is wired
- **WHEN** the deployment is healthy, the domain resolves to it over HTTPS, and storage credentials are present in the service
- **THEN** the page shows the live URL as the headline result
- **AND** confirms the repository, storage bucket, hosting service and domain that back it

#### Scenario: Deployment healthy but domain not verified yet
- **WHEN** the deployment is healthy but domain verification has not completed
- **THEN** the page shows the temporary hosting URL as live
- **AND** shows the custom domain as pending with what is being waited on
