import { providerIds } from '@zerotomvp/contract';
import { loadConfig } from '../src/config.js';

/** Prints what each provider still needs, and the exact redirect URI to register. */
const config = loadConfig();

console.log(`APP_URL: ${config.APP_URL}\n`);
for (const provider of providerIds) {
  const ready = config.isProviderEnabled(provider);
  const mark = ready ? 'configured  ' : 'missing keys';
  console.log(`${mark}  ${provider.padEnd(11)}  redirect: ${config.redirectUri(provider)}`);
}

const missing = providerIds.filter((p) => !config.isProviderEnabled(p));
console.log(
  missing.length
    ? `\n${missing.length} provider(s) left: ${missing.join(', ')}`
    : '\nAll four providers are configured.',
);
