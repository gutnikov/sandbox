## Purpose

Stands up the sandbox's hosting on the user's own Railway workspace - project, environment and a service that runs the image built from the sandbox repository - and reports honestly whether the deployment is actually running.

## ADDED Requirements

### Requirement: The user chooses which Railway workspace pays for the sandbox
After connecting Railway the system SHALL list the workspaces the authorization covers, require an explicit choice, and state before provisioning that Railway will bill the chosen workspace for the running service.

#### Scenario: Workspace selection
- **WHEN** the Railway connection completes
- **THEN** the system lists the available workspaces
- **AND** provisioning starts only after the user picks one

#### Scenario: Cost is disclosed before creation
- **WHEN** the user is about to confirm a workspace
- **THEN** the system states that the sandbox runs on the user's Railway plan and is billed by Railway directly

#### Scenario: Workspace cannot deploy
- **WHEN** Railway refuses to create resources because the workspace lacks an active plan or payment method
- **THEN** the step fails stating that the Railway workspace needs billing enabled
- **AND** links the user to the workspace's billing settings and stays retryable

### Requirement: A project, environment and service are created for the sandbox
The system SHALL create one Railway project per sandbox with a single environment and one service, and SHALL record the project, environment and service identifiers on the sandbox.

#### Scenario: Hosting created
- **WHEN** the user confirms a workspace
- **THEN** the system creates a Railway project named after the sandbox with one environment and one service
- **AND** records the project, environment and service identifiers
- **AND** the Railway card links to the service in Railway's dashboard

#### Scenario: Retry does not duplicate
- **WHEN** the Railway step is retried after a partial failure
- **THEN** the recorded project, environment and service are reused
- **AND** only the missing pieces are created

### Requirement: The service runs the image published by the sandbox repository
The service SHALL be configured to deploy the container image published by the sandbox's build pipeline, including whatever registry credentials are required to pull a private image, and SHALL NOT build the application itself.

#### Scenario: Service points at the published image
- **WHEN** the service is created
- **THEN** its source is the sandbox's container image in the registry
- **AND** credentials allowing Railway to pull that image are configured on the service

#### Scenario: Image not published yet
- **WHEN** the service is created before the first image exists
- **THEN** the step reports hosting as created and waiting for the first build
- **AND** the first successful build produces the first deployment

#### Scenario: Registry credentials rejected
- **WHEN** Railway cannot pull the image because the registry credentials are rejected
- **THEN** the step reports that the image could not be pulled
- **AND** the remedy offered is to re-run the credential configuration, not to reconfigure the repository by hand

### Requirement: Service variables carry the sandbox's configuration
The system SHALL set the service variables the sandbox needs - at minimum the listening port and, once storage exists, the Supabase project URL and keys - and SHALL update them in place when their values change, triggering a redeploy so the running app sees them.

#### Scenario: Storage variables injected
- **WHEN** Supabase provisioning has completed
- **THEN** the Supabase project URL, publishable key and secret key are present as service variables
- **AND** a redeploy is triggered so the running deployment has them

#### Scenario: Variables updated later
- **WHEN** a variable's value changes after the service is running
- **THEN** the system updates it in place and triggers a redeploy
- **AND** does not recreate the service

### Requirement: Deployment state is reported truthfully
The system SHALL report the current deployment as building, deploying, running, crashed or failed, based on Railway's own state, and SHALL NOT present a service as live until it is running.

#### Scenario: Build in progress
- **WHEN** a deployment is being built or started
- **THEN** the card shows it as in progress with a link to the deployment's logs on Railway

#### Scenario: Deployment crashes
- **WHEN** the deployment reaches a crashed or failed state
- **THEN** the card shows the failure, links to the logs, and offers a redeploy
- **AND** the sandbox is not reported as live

#### Scenario: Deployment running
- **WHEN** the deployment reports running
- **THEN** the card shows the Railway-provided URL as reachable

### Requirement: The service is reachable before a custom domain exists
The system SHALL ensure the service has a Railway-provided public domain as soon as it is created, so the user can open the sandbox before binding their own domain.

#### Scenario: Temporary URL available
- **WHEN** the service is created
- **THEN** a Railway-provided public domain exists for it
- **AND** the project page shows that URL as the sandbox's current address
