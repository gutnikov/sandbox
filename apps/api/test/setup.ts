// Local runs pick up apps/api/.env; CI supplies the same variables directly.
try {
  process.loadEnvFile('.env');
} catch {
  // no .env present - the environment is expected to carry the variables
}
