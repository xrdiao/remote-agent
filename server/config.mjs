import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, readConfig, resolveAppEntry } from '../lib/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PORT = Number(process.env.PORT || 3939);
export const TUNNEL = process.argv.includes('--tunnel');
export const HOST = process.env.HOST || (TUNNEL ? '127.0.0.1' : '0.0.0.0');
export const loadConfig = readConfig;
export const CONFIG = loadConfig();
export const APP_DIR = path.join(__dirname, '..', 'app');

export const PUBLISH_REPO = process.argv.find(a => a.startsWith('--publish='))?.slice('--publish='.length) || process.env.CR_PUBLISH_REPO || CONFIG.publishRepo || '';
export const PAGES_BRANCH = process.env.CR_PAGES_BRANCH || CONFIG.pagesBranch || '';
export const DISCOVERY_REPO = CONFIG.discoveryRepo || '';
export const DISCOVERY_BRANCH = CONFIG.discoveryBranch || 'main';
export const DISCOVERY_TOKEN_FILE = CONFIG.discoveryTokenFile || path.join(DATA_DIR, 'discovery-token');
// The Pages app may sit on a custom domain; config.appUrl records its real address when one is known.
export const APP_ORIGIN = (() => {
  const entry = resolveAppEntry({ ...CONFIG, publishRepo: PUBLISH_REPO });
  return entry ? new URL(entry).origin : '';
})();
export const ALLOWED_ORIGINS = new Set([APP_ORIGIN, ...(process.env.CR_ALLOWED_ORIGINS || '').split(',')].filter(Boolean));
