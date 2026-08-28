## Purpose

Puts the sandbox on a domain the user owns: the user picks a zone from their Cloudflare account, the platform registers the hostname on the hosting service and writes the matching DNS record, then confirms the domain actually serves the app over HTTPS.

## ADDED Requirements

### Requirement: The user picks a zone and a hostname from their own Cloudflare account
After connecting Cloudflare the system SHALL list the zones the authorization covers and SHALL require the user to choose a zone and confirm the full hostname before any DNS change is made.

#### Scenario: Zone selection
- **WHEN** the Cloudflare connection completes
- **THEN** the system lists the zones available to that account
- **AND** no DNS record is created until the user confirms a zone and hostname

#### Scenario: Subdomain proposed by default
- **WHEN** the user selects a zone
- **THEN** the system proposes a hostname under that zone derived from the sandbox name
- **AND** the user may edit it, including using the zone apex

#### Scenario: No zones available
- **WHEN** the connected Cloudflare account has no zones
- **THEN** the step explains that a domain must be added to Cloudflare first
- **AND** stays retryable once a zone exists

### Requirement: The hostname is registered on the hosting service before DNS is written
The system SHALL register the chosen hostname as a custom domain on the sandbox's Railway service and use the DNS target Railway returns as the value of the record it creates.

#### Scenario: Custom domain registered
- **WHEN** the user confirms a hostname
- **THEN** the system registers it on the Railway service
- **AND** obtains the DNS target to point the record at

#### Scenario: Hostname already registered elsewhere on Railway
- **WHEN** Railway refuses the hostname because it is already bound to another service
- **THEN** the step fails naming the conflict
- **AND** the user is asked to choose a different hostname

### Requirement: The DNS record is created without clobbering the user's existing records
The system SHALL create the record required to route the hostname to the hosting service, and SHALL NOT overwrite an existing conflicting record without the user's explicit confirmation.

#### Scenario: No conflicting record
- **WHEN** no record exists for the chosen hostname
- **THEN** the system creates the record pointing at the hosting DNS target
- **AND** records that the platform created it

#### Scenario: Conflicting record exists
- **WHEN** a record already exists for that hostname with a different value
- **THEN** the system does not change it
- **AND** shows the existing value and asks the user to confirm replacing it or choose another hostname

#### Scenario: Record already correct
- **WHEN** a record for the hostname already points at the hosting DNS target
- **THEN** the step treats DNS as done and continues to verification

#### Scenario: Proxying does not break verification
- **WHEN** the platform creates the record
- **THEN** it is created in the mode required for the hosting provider to verify ownership and issue a certificate
- **AND** if the user later changes that mode and the domain stops serving, the card reports the domain as unverified rather than live

### Requirement: The bound domain is verified end to end before being called live
The system SHALL verify that the hostname resolves, is verified by the hosting provider, and serves the sandbox over HTTPS, and SHALL only then present it as the sandbox's address.

#### Scenario: Verification succeeds
- **WHEN** the hostname serves the sandbox over HTTPS with a valid certificate
- **THEN** the card shows the domain as live
- **AND** the project page presents it as the sandbox's primary URL

#### Scenario: Waiting on propagation or certificate
- **WHEN** the record exists but the hostname is not yet verified or the certificate is not yet issued
- **THEN** the card shows the domain as pending with what is being waited on
- **AND** the system keeps checking without user action

#### Scenario: Verification does not complete in time
- **WHEN** verification has not succeeded within the allowed wait
- **THEN** the card reports the domain as not verified, states the last observed obstacle, and offers a retry
- **AND** the temporary hosting URL remains presented as live

### Requirement: Domain binding is reversible and repeatable
Re-running the domain step SHALL reuse the existing registration and record rather than creating duplicates, and changing the hostname SHALL leave the previous record in place unless the user asks to remove it.

#### Scenario: Retry after failure
- **WHEN** the domain step is retried
- **THEN** the existing custom domain registration and DNS record are reused
- **AND** no duplicate record is created

#### Scenario: User changes the hostname
- **WHEN** the user binds a different hostname
- **THEN** the new hostname is registered and verified
- **AND** the previously created record is left untouched unless the user asks to remove it
