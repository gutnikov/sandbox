import { randomBytes } from 'node:crypto';
import { and, eq, isNull, lt } from 'drizzle-orm';
import type { ProviderId } from '@zerotomvp/contract';
import { createCodeVerifier } from '@zerotomvp/providers';
import type { Database } from '../db/client.js';
import { oauthAuthorizations } from '../db/schema.js';
import { hashSecret, type SecretCipher } from '../lib/crypto.js';

/** How long a started authorization stays valid before the connection falls back to not_connected. */
export const AUTHORIZATION_TTL_MS = 10 * 60 * 1000;

export interface AuthorizationDeps {
  db: Database;
  cipher: SecretCipher;
  now?: () => Date;
}

export interface StartedAuthorization {
  state: string;
  codeVerifier: string;
  /** Opaque value handed to the browser as a cookie; the row stores only its hash. */
  browserBinding: string;
}

export interface StartArgs {
  provider: ProviderId;
  userId?: string | null;
  sessionId?: string | null;
  redirectTo?: string | null;
}

export async function startAuthorization(
  { db, cipher, now = () => new Date() }: AuthorizationDeps,
  args: StartArgs,
): Promise<StartedAuthorization> {
  const state = randomBytes(32).toString('base64url');
  const codeVerifier = createCodeVerifier();
  const browserBinding = randomBytes(32).toString('base64url');
  const { dataKey, wrappedKey } = cipher.createDataKey();

  await db.insert(oauthAuthorizations).values({
    provider: args.provider,
    stateHash: hashSecret(state),
    codeVerifierCt: cipher.seal(dataKey, codeVerifier),
    dataKeyCt: wrappedKey,
    userId: args.userId ?? null,
    sessionId: args.sessionId ?? null,
    browserBinding: hashSecret(browserBinding),
    redirectTo: args.redirectTo ?? null,
    expiresAt: new Date(now().getTime() + AUTHORIZATION_TTL_MS),
  });

  return { state, codeVerifier, browserBinding };
}

export type ConsumeRejection =
  'unknown_state' | 'state_reused' | 'state_expired' | 'wrong_browser' | 'wrong_session';

export type ConsumeResult =
  | {
      ok: true;
      provider: ProviderId;
      codeVerifier: string;
      userId: string | null;
      sessionId: string | null;
      redirectTo: string | null;
    }
  | { ok: false; reason: ConsumeRejection };

/**
 * Consumes a state value exactly once. The single-use guarantee lives in the UPDATE itself:
 * a replayed callback loses the race and finds nothing to claim (specs/provider-connections).
 */
export async function consumeAuthorization(
  { db, cipher, now = () => new Date() }: AuthorizationDeps,
  args: { state: string; browserBinding: string | null; sessionId: string | null },
): Promise<ConsumeResult> {
  const stateHash = hashSecret(args.state);

  const [row] = await db
    .update(oauthAuthorizations)
    .set({ consumedAt: now() })
    .where(
      and(eq(oauthAuthorizations.stateHash, stateHash), isNull(oauthAuthorizations.consumedAt)),
    )
    .returning();

  if (!row) {
    const [existing] = await db
      .select()
      .from(oauthAuthorizations)
      .where(eq(oauthAuthorizations.stateHash, stateHash));
    return { ok: false, reason: existing ? 'state_reused' : 'unknown_state' };
  }

  if (row.expiresAt.getTime() < now().getTime()) return { ok: false, reason: 'state_expired' };
  if (!args.browserBinding || hashSecret(args.browserBinding) !== row.browserBinding) {
    return { ok: false, reason: 'wrong_browser' };
  }
  // A callback presented by a different session must not bind a connection to it.
  if (row.sessionId && row.sessionId !== args.sessionId) {
    return { ok: false, reason: 'wrong_session' };
  }
  if (!row.codeVerifierCt || !row.dataKeyCt) return { ok: false, reason: 'unknown_state' };

  return {
    ok: true,
    provider: row.provider,
    codeVerifier: cipher.open(cipher.unwrapDataKey(row.dataKeyCt), row.codeVerifierCt),
    userId: row.userId,
    sessionId: row.sessionId,
    redirectTo: row.redirectTo,
  };
}

/** Housekeeping so abandoned authorizations do not accumulate. */
export async function purgeExpiredAuthorizations({
  db,
  now = () => new Date(),
}: AuthorizationDeps): Promise<number> {
  const rows = await db
    .delete(oauthAuthorizations)
    .where(lt(oauthAuthorizations.expiresAt, now()))
    .returning({ id: oauthAuthorizations.id });
  return rows.length;
}
