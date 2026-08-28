## Purpose

Creates object storage for the sandbox in the user's own Supabase organization and hands the resulting connection material to the running app, so the deployed sandbox can read and write files without the user copying keys.

## ADDED Requirements

### Requirement: The user chooses which Supabase organization holds the project
After connecting Supabase the system SHALL list the organizations the authorization grants access to and SHALL require an explicit choice before creating anything, defaulting the selection only when exactly one organization exists.

#### Scenario: Multiple organizations
- **WHEN** the connected Supabase account has more than one organization
- **THEN** the system lists them and waits for the user to choose
- **AND** creates nothing until a choice is made

#### Scenario: Single organization
- **WHEN** the connected account has exactly one organization
- **THEN** that organization is preselected
- **AND** the user can still see which organization will be used before provisioning starts

#### Scenario: No organization available
- **WHEN** the connected account has no organization the authorization can create projects in
- **THEN** the step reports that a Supabase organization is required and links the user to create one
- **AND** the step stays retryable

### Requirement: A dedicated Supabase project is created for the sandbox
The system SHALL create one Supabase project per sandbox in the chosen organization, generate a strong database password that is never displayed and never reused across sandboxes, and record the project reference on the sandbox.

#### Scenario: Project created
- **WHEN** the user confirms the organization and region
- **THEN** the system creates a Supabase project named after the sandbox
- **AND** records its project reference and region
- **AND** the generated database password is stored encrypted and never shown in the UI

#### Scenario: Region choice
- **WHEN** the user is asked where to create the project
- **THEN** a default region is preselected
- **AND** the user may pick another region offered by Supabase before creation

### Requirement: Provisioning waits for the project to become usable
Because Supabase provisions projects asynchronously, the system SHALL poll the project until it reports healthy before creating the bucket or publishing credentials, keeping the step visibly in progress meanwhile and failing with a clear timeout state if it never becomes healthy.

#### Scenario: Project still provisioning
- **WHEN** the newly created project is not yet healthy
- **THEN** the step remains in progress and says the project is still being provisioned
- **AND** the system keeps polling without user action

#### Scenario: Project becomes healthy
- **WHEN** the project reports healthy
- **THEN** the system proceeds to create the storage bucket

#### Scenario: Provisioning exceeds the allowed wait
- **WHEN** the project has not become healthy within the allowed wait
- **THEN** the step fails with a timeout state naming the project reference
- **AND** a retry resumes polling the same project instead of creating a second one

### Requirement: A storage bucket is created for the sandbox
Once the project is healthy the system SHALL create a storage bucket with a known fixed name, and SHALL treat an already-existing bucket of that name as success.

#### Scenario: Bucket created
- **WHEN** the project is healthy and the bucket does not exist
- **THEN** the system creates the bucket
- **AND** records its name on the sandbox

#### Scenario: Bucket already exists
- **WHEN** the step runs again and the bucket already exists
- **THEN** the step succeeds without error and without creating a second bucket

### Requirement: Storage credentials reach the sandbox without passing through the user
The system SHALL deliver the project URL, the publishable key and the secret key to the sandbox's hosting service as service variables, and SHALL never render the secret key in the browser.

#### Scenario: Hosting already provisioned
- **WHEN** the bucket is created and the Railway service exists
- **THEN** the system writes the storage variables to that service
- **AND** triggers a redeploy so the running app picks them up

#### Scenario: Hosting not yet provisioned
- **WHEN** the bucket is created before hosting exists
- **THEN** the credentials are stored encrypted on the platform
- **AND** written to the service as part of the Railway provisioning step

#### Scenario: Secret key never leaves the server
- **WHEN** the project page displays the Supabase card
- **THEN** it shows the project reference, region and bucket name
- **AND** does not show the secret key or the database password

### Requirement: Supabase account limits are surfaced as user-fixable states
When Supabase refuses provisioning because of the user's plan or quota, the step SHALL name the limit and what the user must change, and SHALL NOT retry in a way that would create duplicate projects.

#### Scenario: Free project limit reached
- **WHEN** Supabase refuses project creation because the organization has reached its free project limit
- **THEN** the step fails stating that the organization has no free project slots left
- **AND** offers choosing another organization or upgrading on Supabase as the remedy

#### Scenario: Authorization revoked mid-provisioning
- **WHEN** Supabase rejects a call because the authorization is no longer valid
- **THEN** the connection moves to needs-reconnect
- **AND** the step pauses instead of failing permanently, resuming after the user reconnects
