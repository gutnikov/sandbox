import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  customType,
} from 'drizzle-orm/pg-core';
import { connectionStates, providerIds, stepIds, stepStates } from '@zerotomvp/contract';

/** Ciphertext columns are opaque bytes; only the crypto module ever interprets them. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

export const providerEnum = pgEnum('provider', providerIds);
export const connectionStateEnum = pgEnum('connection_state', connectionStates);
export const stepIdEnum = pgEnum('step_id', stepIds);
export const stepStateEnum = pgEnum('step_state', stepStates);
export const resourceKindEnum = pgEnum('resource_kind', [
  'github_repo',
  'supabase_project',
  'supabase_bucket',
  'railway_project',
  'railway_environment',
  'railway_service',
  'railway_domain',
  'cloudflare_zone',
  'cloudflare_record',
]);
export const deployStatusEnum = pgEnum('deploy_status', [
  'image_published',
  'deploy_requested',
  'deploy_rejected',
  'running',
  'crashed',
]);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Immutable GitHub user id - the identity key, never the login (specs/platform-auth). */
    githubUserId: bigint('github_user_id', { mode: 'bigint' }).notNull(),
    githubLogin: text('github_login').notNull(),
    avatarUrl: text('avatar_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('users_github_user_id_key').on(t.githubUserId)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Only the hash is stored; the cookie carries the secret half. */
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('sessions_token_hash_key').on(t.tokenHash),
    index('sessions_user_idx').on(t.userId),
  ],
);

/** One in-flight authorization request: single-use state plus the PKCE verifier. */
export const oauthAuthorizations = pgTable(
  'oauth_authorizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: providerEnum('provider').notNull(),
    stateHash: text('state_hash').notNull(),
    codeVerifierCt: bytea('code_verifier_ct'),
    dataKeyCt: bytea('data_key_ct'),
    /** Null for the sign-in authorization, set for every provider connect. */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** Binds the callback to the browser that started it. */
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    browserBinding: text('browser_binding').notNull(),
    redirectTo: text('redirect_to'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('oauth_authorizations_state_key').on(t.stateHash)],
);

export const providerConnections = pgTable(
  'provider_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: providerEnum('provider').notNull(),
    state: connectionStateEnum('state').notNull().default('not_connected'),
    /** Provider-side account identifier, used to refuse a reconnect from a different account. */
    accountRef: text('account_ref'),
    accountLabel: text('account_label'),
    grantedScopes: text('granted_scopes').array().notNull().default([]),
    accessTokenCt: bytea('access_token_ct'),
    refreshTokenCt: bytea('refresh_token_ct'),
    /** Per-connection data key, wrapped by the master key (design.md decision 5). */
    dataKeyCt: bytea('data_key_ct'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    message: text('message'),
    connectedAt: timestamp('connected_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('provider_connections_user_provider_key').on(t.userId, t.provider)],
);

export const sandboxes = pgTable(
  'sandboxes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Deterministic slug driving every provider resource name (design.md decision 4). */
    slug: text('slug').notNull(),
    hostingUrl: text('hosting_url'),
    customHostname: text('custom_hostname'),
    liveUrl: text('live_url'),
    /** Hash of the platform-issued secret the repo's workflow presents to the deploy webhook. */
    deploySecretHash: text('deploy_secret_hash'),
    /** The repository's own verdict on its latest commit, refreshed by the deploy watcher. */
    checkState: text('check_state'),
    checkCommit: text('check_commit'),
    checkUrl: text('check_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sandboxes_slug_key').on(t.slug), index('sandboxes_user_idx').on(t.userId)],
);

/** Every resource the platform created in a user's provider account, one row per kind. */
export const sandboxResources = pgTable(
  'sandbox_resources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id, { onDelete: 'cascade' }),
    kind: resourceKindEnum('kind').notNull(),
    externalId: text('external_id').notNull(),
    url: text('url'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sandbox_resources_sandbox_kind_key').on(t.sandboxId, t.kind)],
);

/**
 * Secrets that belong to a sandbox rather than to a connection: the database password Supabase
 * demands, the project keys the running app needs. Encrypted the same way tokens are.
 */
export const sandboxSecrets = pgTable(
  'sandbox_secrets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    valueCt: bytea('value_ct').notNull(),
    dataKeyCt: bytea('data_key_ct').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sandbox_secrets_sandbox_name_key').on(t.sandboxId, t.name)],
);

/** The target a user picked for a provider: a Railway workspace, a Supabase org, a zone. */
export const sandboxSelections = pgTable(
  'sandbox_selections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id, { onDelete: 'cascade' }),
    provider: providerEnum('provider').notNull(),
    targetId: text('target_id').notNull(),
    targetLabel: text('target_label').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sandbox_selections_sandbox_provider_key').on(t.sandboxId, t.provider)],
);

export const provisioningSteps = pgTable(
  'provisioning_steps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id, { onDelete: 'cascade' }),
    step: stepIdEnum('step').notNull(),
    state: stepStateEnum('state').notNull().default('blocked'),
    attempt: integer('attempt').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    resourceRef: text('resource_ref'),
    blockedReason: text('blocked_reason'),
    choicePrompt: text('choice_prompt'),
    /** Mapped failure (cause, blame, remedy), never a raw provider payload. */
    failure: jsonb('failure').$type<Record<string, unknown>>(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('provisioning_steps_sandbox_step_key').on(t.sandboxId, t.step)],
);

export const deployEvents = pgTable(
  'deploy_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id, { onDelete: 'cascade' }),
    status: deployStatusEnum('status').notNull(),
    commitSha: text('commit_sha'),
    imageDigest: text('image_digest'),
    message: text('message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('deploy_events_sandbox_idx').on(t.sandboxId, t.createdAt)],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    sandboxId: uuid('sandbox_id').references(() => sandboxes.id, { onDelete: 'set null' }),
    provider: providerEnum('provider'),
    action: text('action').notNull(),
    /** Redacted before it gets here; never holds credential material. */
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
    succeeded: boolean('succeeded').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_user_idx').on(t.userId, t.createdAt)],
);
