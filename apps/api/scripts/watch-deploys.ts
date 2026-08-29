import { loadConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { watchDeployments } from '../src/provisioning/deploy-watcher.js';

const services = createServices(loadConfig());
const triggered = await watchDeployments({ ...services, log: services.log });
console.log(`asked hosting to deploy for ${triggered} sandbox(es)`);
process.exit(0);
