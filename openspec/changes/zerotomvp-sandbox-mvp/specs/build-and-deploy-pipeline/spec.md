## Purpose

The end-to-end contract of a sandbox: a commit in the user's GitHub repository becomes a published image, that image becomes the running deployment on their hosting, and the result is reachable at their domain with working storage access.

## ADDED Requirements

### Requirement: The sandbox template ships a working build and deploy workflow
The template repository SHALL contain the placeholder application, a container build definition, and a workflow that builds and publishes the image, so that a generated sandbox is deployable with no further edits by the user.

#### Scenario: Generated repository is deployable as-is
- **WHEN** a sandbox repository is generated from the template
- **THEN** it contains the application source, the container build definition, and the delivery workflow
- **AND** no manual edit is required for the first deployment to succeed

#### Scenario: Template reports what the platform wired
- **WHEN** the placeholder application is served
- **THEN** it renders a page identifying the sandbox
- **AND** exposes an endpoint reporting whether storage configuration is present and the bucket is reachable

### Requirement: A push to the default branch is checked and deployed
Every push to the sandbox repository's default branch SHALL be built by the hosting provider from the repository's own build definition, and SHALL also be checked in the repository's CI so a broken commit is visible without reading hosting logs.

#### Scenario: Successful push
- **WHEN** a commit is pushed to the default branch
- **THEN** the repository's check builds that commit
- **AND** the platform notices the branch has moved and asks the hosting provider to deploy that
  exact commit
- **AND** the hosting provider builds and deploys it

#### Scenario: The repository is never given a way to deploy itself
- **WHEN** the sandbox repository is inspected
- **THEN** it holds no credential that could reach the hosting provider
- **AND** deployment is triggered by the platform, which holds the user's grant

#### Scenario: Build fails
- **WHEN** the build fails
- **THEN** the failure is visible on the project page
- **AND** the previously deployed version keeps running

#### Scenario: Hosting not provisioned yet
- **WHEN** a push happens before hosting exists
- **THEN** the repository's check still runs and reports the build
- **AND** nothing is deployed until hosting is provisioned

### Requirement: The delivered sandbox is reachable and storage-connected
A sandbox SHALL be considered delivered only when the deployed application answers over HTTPS at the bound domain and can reach its storage bucket using the credentials injected by the platform.

#### Scenario: End-to-end acceptance
- **WHEN** GitHub, Supabase, Railway and Cloudflare steps have all completed for a sandbox
- **THEN** requesting the bound domain over HTTPS returns the template page from the deployed image
- **AND** the application's storage endpoint reports the bucket as reachable
- **AND** the project page shows the sandbox as live

#### Scenario: Storage credentials missing at runtime
- **WHEN** the deployed application starts without storage configuration
- **THEN** it still serves the page
- **AND** its storage endpoint reports storage as not configured rather than crashing

#### Scenario: Content change reaches the live domain
- **WHEN** the user edits the page in the repository and pushes
- **THEN** the change is served at the bound domain after the pipeline completes
- **AND** no manual step is required from the user

### Requirement: The repository holds no credentials at all
The sandbox repository SHALL contain no hosting, registry or storage credential, and none SHALL appear in its build logs or in the built image.

#### Scenario: Nothing to steal in the repository
- **WHEN** the sandbox repository is inspected
- **THEN** it carries no secret the platform placed there
- **AND** the repository being public therefore exposes no credential

#### Scenario: Image is free of platform credentials
- **WHEN** the built image is inspected
- **THEN** it contains no hosting tokens or storage secret keys baked into layers
- **AND** runtime configuration is supplied by the hosting service's variables
