import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { loadConfig } from '../config.js';

const config = loadConfig();
const here = path.dirname(fileURLToPath(import.meta.url));
const client = postgres(config.DATABASE_URL, { max: 1 });

await migrate(drizzle(client), { migrationsFolder: path.resolve(here, '../../drizzle') });
await client.end();
console.log('migrations applied');
