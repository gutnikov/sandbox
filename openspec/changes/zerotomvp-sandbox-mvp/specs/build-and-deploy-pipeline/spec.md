## Purpose

The end-to-end contract of a sandbox: a commit in the user's GitHub repository becomes a published image, that image becomes the running deployment on their hosting, and the result is reachable at their domain with working storage access.

## ADDED Requirements

### Requirement: The sandbox template ships a working build and deploy workflow
The template repository SHALL contain the placeholder application, a container build definition, and a workflow that builds and publishes the image, so that a generated sandbox is deployable with no further edits by the user.

#### Scenario: Generated repository is deployable as-is
- **WHEN** a sandbox repository is generated from the template
- **THEN** it contains the application source, the container build definition, and the delivery workflow
- **AND** no manual edit is required for the first deployment to succeed

#### Scenario: Template is intentionally minimal
- **WHEN** the placeholder application is served
- **THEN** it renders a single page identifying the sandbox
- **AND** exposes an endpoint reporting whether storage configuration is present and the bucket is reachable

### Requirement: A push to the default branch publishes an image
Every push to the sandbox repository's default branch SHALL build a container image and publish it to the registry, tagged with the commit it was built from, and the workflow SHALL fail loudly rather than publish a partial image.

#### Scenario: Successful build
- **WHEN** a commit is pushed to the default branch
- **THEN** the workflow builds the image and publishes it tagged with that commit
- **AND** also updates the moving tag the hosting service pulls

#### Scenario: Build fails
- **WHEN** the build fails
- **THEN** no image is published
- **AND** no redeploy is triggered
- **AND** the failure is visible on the project page

### Requirement: A published image is deployed to the hosting service
After a successful publish the workflow SHALL trigger a deployment of that exact image on the sandbox's hosting service, and the deployment SHALL become the running version once healthy.

#### Scenario: Redeploy triggered
- **WHEN** the image for a commit has been published
- **THEN** the workflow triggers a deployment of that image on the sandbox's service
- **AND** the project page shows the deployment progressing

#### Scenario: Hosting not provisioned yet
- **WHEN** a push happens before hosting exists
- **THEN** the workflow publishes the image and skips the deployment step without failing
- **AND** the first deployment happens when hosting is provisioned

#### Scenario: Deployment rejected
- **WHEN** the hosting service rejects the deployment request
- **THEN** the workflow fails with the provider's reason
- **AND** the project page shows the sandbox as not updated, with the previous version still running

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

### Requirement: Pipeline credentials stay out of build output
Credentials used by the workflow SHALL be provided as repository secrets, SHALL NOT be written into the image, and SHALL NOT appear in build logs.

#### Scenario: Logs are clean
- **WHEN** the workflow runs
- **THEN** no credential value appears in the workflow logs

#### Scenario: Image is free of platform credentials
- **WHEN** the published image is inspected
- **THEN** it contains no registry credentials, hosting tokens, or storage secret keys baked into layers
- **AND** runtime configuration is supplied by the hosting service's variables
