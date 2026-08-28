## Purpose

Defines the one connection scheme every provider follows - authorize, consent, store, refresh, reconnect, disconnect - so that GitHub, Supabase, Railway and Cloudflare are wired identically from the user's point of view and a fifth provider adds no new concepts.

## ADDED Requirements

### Requirement: Every provider uses the same connection lifecycle
Each provider connection SHALL be in exactly one of these states: `not_connected`, `connecting`, `connected`, `needs_reconnect`, `disconnected`. The transitions and the user-facing meaning of each state SHALL be identical for GitHub, Supabase, Railway and Cloudflare.

#### Scenario: Uniform connect entry point
- **WHEN** a user activates `Connect` on any provider card
- **THEN** the connection enters `connecting`
- **AND** the browser is redirected to that provider's authorization page
- **AND** the sequence of steps presented to the user is the same regardless of which provider was chosen

#### Scenario: Successful authorization
- **WHEN** the provider redirects back with a valid authorization code and matching state
- **THEN** the system exchanges the code for tokens and moves the connection to `connected`
- **AND** returns the user to the project page with that provider's card showing as connected

#### Scenario: Authorization abandoned
- **WHEN** a connection has been in `connecting` past its bounded timeout with no callback
- **THEN** the connection returns to `not_connected`
- **AND** the card offers `Connect` again

### Requirement: Authorization requests are integrity-protected
Every authorization request SHALL carry a single-use state value bound to the user's session, SHALL use PKCE where the provider supports it, and SHALL only accept callbacks on redirect URIs pre-registered with that provider.

#### Scenario: Replayed callback is refused
- **WHEN** a callback presents a state value that was already consumed
- **THEN** the system refuses the exchange and leaves the existing connection unchanged

#### Scenario: Callback for a different user's session
- **WHEN** a callback's state value does not belong to the session presenting it
- **THEN** the system refuses the exchange
- **AND** records the rejection in the audit log

### Requirement: Only the scopes needed for the promised provisioning are requested
The system SHALL request the minimum provider scopes required to perform the sandbox provisioning it advertises, and SHALL present the user, before redirecting, with what the platform will do with that access.

#### Scenario: Consent preview before redirect
- **WHEN** a user activates `Connect` for a provider
- **THEN** the system states which resources it will create or modify on that provider before the redirect happens

#### Scenario: Insufficient scope granted
- **WHEN** the returned token lacks a scope the provisioning step requires
- **THEN** the connection is marked `needs_reconnect` with an explanation of the missing permission
- **AND** no partial provisioning is attempted

### Requirement: Provider credentials are protected at rest and in use
Access tokens, refresh tokens and any provider-issued secret SHALL be encrypted at rest with a key that is not stored in the database, SHALL never be sent to the browser, and SHALL never appear in logs, error messages, or analytics events.

#### Scenario: Tokens are not exposed to the client
- **WHEN** the project page loads connection status for any provider
- **THEN** the response contains the connection state, the provider account label, and the granted scopes
- **AND** contains no access token, refresh token, or provider secret

#### Scenario: Provider error containing a token
- **WHEN** a provider returns an error payload that echoes credential material
- **THEN** the system redacts the credential before storing or displaying the error

### Requirement: Access tokens are refreshed automatically
For providers that issue refresh tokens, the system SHALL refresh an access token before or upon expiry without user interaction, and SHALL request offline access at authorization time so that provisioning can continue after the initial access token expires.

#### Scenario: Expired access token during provisioning
- **WHEN** a provisioning call fails because the access token has expired and a refresh token is held
- **THEN** the system refreshes the token and retries the call once
- **AND** the user sees no interruption

#### Scenario: Refresh token rejected
- **WHEN** a token refresh is rejected by the provider, for example because the user revoked access on the provider's side
- **THEN** the connection moves to `needs_reconnect`
- **AND** the project page asks the user to reconnect that provider
- **AND** in-flight provisioning for that provider stops rather than retrying in a loop

### Requirement: One live connection per provider per user
A user SHALL have at most one live connection per provider. Reconnecting SHALL replace the stored credentials in place and keep the sandbox's existing provisioned resources associated with the connection.

#### Scenario: Reconnect after revocation
- **WHEN** a user reconnects a provider that is in `needs_reconnect`
- **THEN** the new credentials replace the old ones
- **AND** previously provisioned resources for that provider remain linked to the sandbox
- **AND** provisioning resumes from the step that was blocked

#### Scenario: Reconnect with a different provider account
- **WHEN** the reconnect authorizes a different provider account than the one that owns the provisioned resources
- **THEN** the system refuses to bind the connection
- **AND** explains which provider account is expected

### Requirement: Disconnect destroys platform access without destroying user resources
Disconnecting a provider SHALL delete the stored credentials, stop all further calls to that provider, and leave every resource already created in the user's provider account intact, with its identifiers still shown to the user.

#### Scenario: User disconnects a provider
- **WHEN** a user disconnects a provider
- **THEN** the stored tokens are deleted and the connection state becomes `disconnected`
- **AND** the platform makes no further API calls for that connection
- **AND** the card still shows what was created, with a link to it on the provider

#### Scenario: Disconnect does not cascade
- **WHEN** a user disconnects one provider
- **THEN** the other provider connections and their provisioned resources are unaffected
