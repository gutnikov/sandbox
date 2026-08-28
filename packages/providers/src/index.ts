import { providerIds, type ProviderId } from '@zerotomvp/contract';
import { createGithubAdapter } from './github.js';
import { createSupabaseAdapter } from './supabase.js';
import { createRailwayAdapter } from './railway.js';
import { createCloudflareAdapter } from './cloudflare.js';
import type { AdapterDeps, ProviderAdapter } from './types.js';

export * from './types.js';
export * from './pkce.js';

export type ProviderRegistry = Record<ProviderId, ProviderAdapter>;

export function createProviderRegistry(
  deps: AdapterDeps = { fetch: globalThis.fetch },
): ProviderRegistry {
  const registry: ProviderRegistry = {
    github: createGithubAdapter(deps),
    supabase: createSupabaseAdapter(deps),
    railway: createRailwayAdapter(deps),
    cloudflare: createCloudflareAdapter(deps),
  };
  // Guards against a provider being added to the contract but not wired here.
  for (const id of providerIds) {
    if (!registry[id]) throw new Error(`no adapter registered for ${id}`);
  }
  return registry;
}
