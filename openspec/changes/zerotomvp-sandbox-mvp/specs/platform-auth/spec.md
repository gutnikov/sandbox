## Purpose

Lets a visitor become an identified zerotomvp user by authorizing GitHub, and keeps that identity available across visits so their sandbox and provider connections can be found again.

## ADDED Requirements

### Requirement: Sign-in starts from the single landing action
The landing page SHALL expose exactly one primary action, `Create sandbox`, and SHALL NOT require any form input before authorization. Activating it for an unauthenticated visitor SHALL start GitHub authorization.

#### Scenario: Anonymous visitor starts a sandbox
- **WHEN** an unauthenticated visitor activates `Create sandbox`
- **THEN** the system redirects the browser to GitHub's authorization page
- **AND** the request carries the platform's client identifier, the sandbox scopes, and a single-use opaque state value bound to the visitor's browser

#### Scenario: Landing page asks for nothing else
- **WHEN** an unauthenticated visitor loads the landing page
- **THEN** the page presents `Create sandbox` as the only action required to begin
- **AND** no account, project name, or provider choice is requested before authorization

### Requirement: A GitHub identity maps to exactly one platform account
On a successful authorization callback the system SHALL identify the account by the immutable GitHub user id, creating the account on first use and reusing it afterwards, even if the GitHub login name or email has changed.

#### Scenario: First authorization creates an account
- **WHEN** a GitHub user id is seen for the first time on a successful callback
- **THEN** the system creates one platform account for that id
- **AND** stores the GitHub login and avatar for display only

#### Scenario: Returning user is recognized after a rename
- **WHEN** a user who previously signed in authorizes again with the same GitHub user id but a changed login name
- **THEN** the system signs them into their existing account
- **AND** does not create a second account
- **AND** updates the displayed login name

### Requirement: Authenticated visitors reach their existing work
A visitor with a valid session SHALL be taken to their existing sandbox rather than being asked to authorize again, and SHALL NOT be able to create a second sandbox in this MVP.

#### Scenario: Returning user with a sandbox
- **WHEN** an authenticated user who already owns a sandbox activates `Create sandbox` or opens the landing page
- **THEN** the system opens that sandbox's project page
- **AND** no new repository is created

### Requirement: Sessions are browser-bound and revocable
The system SHALL issue a session credential that is not readable by page scripts, expires after a bounded period of inactivity, and is invalidated on sign-out.

#### Scenario: Session survives a reload
- **WHEN** an authenticated user reloads the project page within the session lifetime
- **THEN** the system keeps them signed in without a new authorization round trip

#### Scenario: Sign-out ends the session
- **WHEN** a user signs out
- **THEN** the session credential is invalidated server-side
- **AND** a subsequent request with that credential is treated as unauthenticated
- **AND** the user's stored provider connections are left untouched

#### Scenario: Expired session
- **WHEN** a request arrives with a session that has passed its expiry
- **THEN** the system treats the request as unauthenticated and returns the visitor to the landing page

### Requirement: Authorization failures are recoverable and never silent
When GitHub authorization does not complete, the system SHALL return the visitor to the landing page with a plain-language explanation and a way to retry, and SHALL NOT create an account or a sandbox.

#### Scenario: User denies access on GitHub
- **WHEN** the callback reports that the user denied the authorization request
- **THEN** the system shows that access was not granted and offers to try again
- **AND** no account or repository is created

#### Scenario: State value does not match
- **WHEN** a callback arrives with a missing, unknown, reused, or expired state value
- **THEN** the system rejects the callback without exchanging the code
- **AND** reports that the sign-in attempt could not be verified and must be restarted

#### Scenario: GitHub is unavailable
- **WHEN** the authorization code exchange fails because GitHub returns an error or times out
- **THEN** the system reports that GitHub could not be reached and offers to retry
- **AND** retrying starts a fresh authorization request
