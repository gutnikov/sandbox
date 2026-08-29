import { z } from 'zod';
import type { ProviderId } from '@zerotomvp/contract';

/** Per-provider OAuth client. Optional at boot so the platform can ship one provider at a time. */
const ProviderCredentials = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});
export type ProviderCredentials = z.infer<typeof ProviderCredentials>;

/**
 * Configuration is validated once at boot: a missing secret must stop the process,
 * never surface later as a failed provider call (design.md decision 5).
 */
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('127.0.0.1'),
  /** Public origin of the platform, used to build OAuth redirect URIs. */
  APP_URL: z.string().url().default('http://localhost:5173'),
  DATABASE_URL: z.string().url(),
  /** Base64 32-byte master key wrapping every per-connection data key. */
  MASTER_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'MASTER_KEY must be 32 bytes base64'),
  /** Directory of built SPA assets, served by this process in production. */
  WEB_DIST: z.string().default('../../web/dist'),

  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  SUPABASE_CLIENT_ID: z.string().optional(),
  SUPABASE_CLIENT_SECRET: z.string().optional(),
  RAILWAY_CLIENT_ID: z.string().optional(),
  RAILWAY_CLIENT_SECRET: z.string().optional(),
  CLOUDFLARE_CLIENT_ID: z.string().optional(),
  CLOUDFLARE_CLIENT_SECRET: z.string().optional(),

  /** Where Supabase projects are created until the user is offered a choice. */
  SUPABASE_DEFAULT_REGION: z.string().default('eu-central-1'),

  /** Template the sandbox repository is generated from, as `owner/name`. */
  TEMPLATE_REPO: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/, 'TEMPLATE_REPO must look like owner/name')
    .default('gutnikov/sandbox-template'),
});

export type Config = z.infer<typeof Env> & {
  isProduction: boolean;
  /** Credentials for a provider, or null when that provider is not configured yet. */
  providerCredentials(provider: ProviderId): ProviderCredentials | null;
  /** Where the provider sends the user back. Registered with the provider verbatim. */
  redirectUri(provider: ProviderId): string;
  isProviderEnabled(provider: ProviderId): boolean;
  /** False for localhost: a GitHub runner cannot call back into a laptop. */
  isPubliclyReachable: boolean;
  deployWebhookUrl: string;
};

const credentialKeys = {
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
  supabase: ['SUPABASE_CLIENT_ID', 'SUPABASE_CLIENT_SECRET'],
  railway: ['RAILWAY_CLIENT_ID', 'RAILWAY_CLIENT_SECRET'],
  cloudflare: ['CLOUDFLARE_CLIENT_ID', 'CLOUDFLARE_CLIENT_SECRET'],
} as const satisfies Record<ProviderId, readonly [string, string]>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new Error(`Invalid configuration:\n${issues.join('\n')}`);
  }
  const env = parsed.data;

  const providerCredentials = (provider: ProviderId): ProviderCredentials | null => {
    const [idKey, secretKey] = credentialKeys[provider];
    const clientId = env[idKey];
    const clientSecret = env[secretKey];
    if (!clientId || !clientSecret) return null;
    return { clientId, clientSecret };
  };

  const appHost = new URL(env.APP_URL).hostname;

  return {
    ...env,
    isProduction: env.NODE_ENV === 'production',
    isPubliclyReachable: !['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(appHost),
    deployWebhookUrl: `${env.APP_URL.replace(/\/$/, '')}/api/hooks/deploy`,
    providerCredentials,
    isProviderEnabled: (provider) => providerCredentials(provider) !== null,
    redirectUri: (provider) => `${env.APP_URL.replace(/\/$/, '')}/api/auth/${provider}/callback`,
  };
}
