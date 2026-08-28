import { and, eq, lt } from 'drizzle-orm';
import type { ConnectionView, ProviderId } from '@zerotomvp/contract';
import { providerIds } from '@zerotomvp/contract';
import {
  accountsMatch,
  type ProviderAccount,
  type ProviderRegistry,
  type TokenSet,
} from '@zerotomvp/providers';
import type { Database } from '../db/client.js';
import { providerConnections } from '../db/schema.js';
import { recordAudit } from '../lib/audit.js';
import type { SecretCipher } from '../lib/crypto.js';
import { emptyConnectionView, toConnectionView } from '../domain/connections.js';
import { AUTHORIZATION_TTL_MS } from './authorization.js';

export interface ConnectionDeps {
  db: Database;
  cipher: SecretCipher;
  registry: ProviderRegistry;
  now?: () => Date;
}

/** Marks the start of an authorization so the card can show it as in progress. */
export async function beginConnecting(
  { db, now = () => new Date() }: ConnectionDeps,
  args: { userId: string; provider: ProviderId },
): Promise<void> {
  await db
    .insert(providerConnections)
    .values({ userId: args.userId, provider: args.provider, state: 'connecting', updatedAt: now() })
    .onConflictDoUpdate({
      target: [providerConnections.userId, providerConnections.provider],
      // A fresh attempt clears the previous explanation but keeps the account it is bound to.
      set: { state: 'connecting', message: null, updatedAt: now() },
    });
}

export type CompleteRejection =
  | { reason: 'account_mismatch'; expected: string; message: string }
  | { reason: 'insufficient_scope'; missing: string; message: string };

export type CompleteResult =
  { ok: true; view: ConnectionView } | ({ ok: false } & CompleteRejection);

/**
 * Stores freshly granted credentials and decides whether the connection is usable.
 * Credentials are always written - a token that lacks a scope is still the token the user will
 * re-grant from - but the connection only reaches `connected` when the access check passes.
 */
export async function completeConnection(
  deps: ConnectionDeps,
  args: {
    userId: string;
    provider: ProviderId;
    tokens: TokenSet;
    account: ProviderAccount;
  },
): Promise<CompleteResult> {
  const { db, cipher, registry, now = () => new Date() } = deps;
  const adapter = registry[args.provider];

  const [existing] = await db
    .select()
    .from(providerConnections)
    .where(
      and(
        eq(providerConnections.userId, args.userId),
        eq(providerConnections.provider, args.provider),
      ),
    );

  if (existing?.accountRef && !accountsMatch(adapter, existing.accountRef, args.account.ref)) {
    const message = `This sandbox is wired to ${existing.accountLabel ?? 'another account'} on ${args.provider}. Reconnect with that account, or disconnect first.`;
    await db
      .update(providerConnections)
      .set({ state: 'needs_reconnect', message, updatedAt: now() })
      .where(eq(providerConnections.id, existing.id));
    await recordAudit(db, {
      action: 'connection.callback_rejected',
      userId: args.userId,
      provider: args.provider,
      succeeded: false,
      detail: { reason: 'account_mismatch' },
    });
    return {
      ok: false,
      reason: 'account_mismatch',
      expected: existing.accountLabel ?? '',
      message,
    };
  }

  const access = await adapter.checkAccess(tokenOf(args.tokens));
  const usable = access.ok;
  const message = usable
    ? null
    : `zerotomvp did not receive the "${access.missing}" permission on ${args.provider}, so it cannot provision anything yet. Reconnect and grant it.`;

  const { dataKey, wrappedKey } = cipher.createDataKey();
  const values = {
    userId: args.userId,
    provider: args.provider,
    state: usable ? ('connected' as const) : ('needs_reconnect' as const),
    accountRef: args.account.ref,
    accountLabel: args.account.label,
    grantedScopes: args.tokens.grantedScopes,
    accessTokenCt: cipher.seal(dataKey, args.tokens.accessToken),
    refreshTokenCt: args.tokens.refreshToken
      ? cipher.seal(dataKey, args.tokens.refreshToken)
      : null,
    dataKeyCt: wrappedKey,
    accessTokenExpiresAt: args.tokens.expiresAt,
    message,
    connectedAt: usable ? now() : null,
    updatedAt: now(),
  };

  const [row] = await db
    .insert(providerConnections)
    .values(values)
    .onConflictDoUpdate({
      target: [providerConnections.userId, providerConnections.provider],
      set: values,
    })
    .returning();

  await recordAudit(db, {
    action: existing?.connectedAt ? 'connection.reconnect' : 'connection.connect',
    userId: args.userId,
    provider: args.provider,
    succeeded: usable,
    detail: { account: args.account.label, scopes: args.tokens.grantedScopes },
  });

  if (!usable) {
    return {
      ok: false,
      reason: 'insufficient_scope',
      missing: access.ok ? '' : access.missing,
      message: message!,
    };
  }
  return { ok: true, view: toConnectionView(row!) };
}

function tokenOf(tokens: TokenSet): string {
  return tokens.accessToken;
}

/** Called when a refresh fails: the credential is dead, so dependent work must stop. */
export async function markNeedsReconnect(
  { db, now = () => new Date() }: ConnectionDeps,
  args: { userId: string; provider: ProviderId; message: string },
): Promise<void> {
  await db
    .update(providerConnections)
    .set({ state: 'needs_reconnect', message: args.message, updatedAt: now() })
    .where(
      and(
        eq(providerConnections.userId, args.userId),
        eq(providerConnections.provider, args.provider),
      ),
    );
  await recordAudit(db, {
    action: 'connection.needs_reconnect',
    userId: args.userId,
    provider: args.provider,
    succeeded: false,
    detail: { message: args.message },
  });
}

/**
 * Deletes the platform's access and nothing else: resources created in the user's provider
 * account stay, and the identifiers stay visible (specs/provider-connections).
 */
export async function disconnect(
  { db, now = () => new Date() }: ConnectionDeps,
  args: { userId: string; provider: ProviderId },
): Promise<void> {
  await db
    .update(providerConnections)
    .set({
      state: 'disconnected',
      accessTokenCt: null,
      refreshTokenCt: null,
      dataKeyCt: null,
      accessTokenExpiresAt: null,
      grantedScopes: [],
      message: null,
      connectedAt: null,
      updatedAt: now(),
    })
    .where(
      and(
        eq(providerConnections.userId, args.userId),
        eq(providerConnections.provider, args.provider),
      ),
    );
  await recordAudit(db, {
    action: 'connection.disconnect',
    userId: args.userId,
    provider: args.provider,
  });
}

/** Every provider always has a card, connected or not. */
export async function listConnections(
  { db }: ConnectionDeps,
  userId: string,
): Promise<ConnectionView[]> {
  const rows = await db
    .select()
    .from(providerConnections)
    .where(eq(providerConnections.userId, userId));
  const byProvider = new Map(rows.map((row) => [row.provider, toConnectionView(row)]));
  return providerIds.map((id) => byProvider.get(id) ?? emptyConnectionView(id));
}

/** An authorization the user walked away from returns the card to its offer-to-connect state. */
export async function expireStaleConnecting({
  db,
  now = () => new Date(),
}: ConnectionDeps): Promise<number> {
  const rows = await db
    .update(providerConnections)
    .set({ state: 'not_connected', updatedAt: now() })
    .where(
      and(
        eq(providerConnections.state, 'connecting'),
        lt(providerConnections.updatedAt, new Date(now().getTime() - AUTHORIZATION_TTL_MS)),
      ),
    )
    .returning({ id: providerConnections.id });
  return rows.length;
}
