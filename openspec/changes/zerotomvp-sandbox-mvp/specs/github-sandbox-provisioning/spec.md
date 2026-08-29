## Purpose

Turns a fresh GitHub authorization into a working sandbox repository in the user's own account, generated from the zerotomvp template and configured so the delivery pipeline can build and ship it.

## ADDED Requirements

### Requirement: The sandbox repository is generated from the template into the user's account
Immediately after GitHub authorization the system SHALL create a repository owned by the authorizing user from the zerotomvp sandbox template, preserving the template's files and its delivery workflow.

#### Scenario: Repository created on first sandbox
- **WHEN** a user completes GitHub authorization and has no sandbox yet
- **THEN** the system creates a repository in that user's GitHub account from the template
- **AND** the repository contains the template's placeholder page, container build file, and delivery workflow
- **AND** the sandbox record stores the repository's owner, name, id, default branch and URL

#### Scenario: Repository is public, and the user is told why
- **WHEN** the sandbox repository is created
- **THEN** it is public
- **AND** the user is told, before authorizing, that the sandbox repository will be public
- **AND** the reason is stated: the hosting provider reads the repository directly, and a private
  one requires the user to link their hosting account to GitHub by hand

#### Scenario: A repository that was made private is reopened
- **WHEN** provisioning runs against a sandbox repository that has been made private
- **THEN** the system makes it public again so hosting can keep reading it
- **AND** does not touch any other repository setting

### Requirement: Repository naming is predictable and collision-safe
The system SHALL derive the repository name from a fixed sandbox prefix, and on a name collision in the user's account SHALL pick the next available suffixed name rather than failing or writing into an existing repository.

#### Scenario: Name is free
- **WHEN** the derived name is not taken in the user's account
- **THEN** the repository is created with that name

#### Scenario: Name is taken by an unrelated repository
- **WHEN** the derived name already exists in the user's account and was not created by this platform
- **THEN** the system creates the repository under the next available suffixed name
- **AND** does not modify the existing repository

### Requirement: Provisioning is idempotent under retry
Repeating the GitHub provisioning step for a sandbox SHALL NOT create a second repository. If a previous attempt created the repository but failed afterwards, the retry SHALL adopt that repository and continue from the failed step.

#### Scenario: Retry after a post-creation failure
- **WHEN** a previous attempt created the repository but failed while configuring it
- **AND** the user retries the GitHub step
- **THEN** the system reuses the recorded repository
- **AND** completes the remaining configuration
- **AND** no additional repository appears in the user's account

#### Scenario: Duplicate concurrent requests
- **WHEN** two provisioning requests for the same sandbox run concurrently
- **THEN** exactly one repository is created

### Requirement: The repository is configured for the delivery pipeline
After creation the system SHALL ensure GitHub Actions is enabled for the repository and SHALL write the repository secrets and variables the delivery workflow needs, updating them in place whenever downstream provisioning produces new values.

#### Scenario: Pipeline configuration written
- **WHEN** repository creation succeeds
- **THEN** GitHub Actions is enabled for the repository
- **AND** the workflow's required secrets and variables exist in the repository

#### Scenario: Values updated after Railway provisioning
- **WHEN** the Railway step later produces the service identifiers the workflow needs
- **THEN** the system updates the repository secrets and variables in place
- **AND** does not require the user to copy any value by hand

#### Scenario: Secrets are write-only
- **WHEN** the system writes a repository secret
- **THEN** the value is encrypted for the repository's public key before it leaves the platform
- **AND** the value is never read back or displayed to the user

### Requirement: GitHub failures are reported as actionable states
When repository provisioning fails, the sandbox SHALL enter a failed state naming the cause in plain language and offering the matching remedy, and SHALL be retryable once the cause is removed.

#### Scenario: Missing repository permission
- **WHEN** the GitHub API refuses repository creation because the granted authorization lacks repository scope
- **THEN** the step fails with an explanation that repository access was not granted
- **AND** the remedy offered is to reconnect GitHub with the required permission

#### Scenario: Rate limited by GitHub
- **WHEN** GitHub responds that the rate limit is exhausted
- **THEN** the step reports that GitHub is temporarily rate limiting the account and when it can be retried
- **AND** the system retries automatically after the reported reset time

#### Scenario: Template repository unavailable
- **WHEN** the template repository cannot be read
- **THEN** the step fails with a platform-side error that does not blame the user
- **AND** the failure is recorded for operators
