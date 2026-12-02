import { agentDefinitions } from './agents/definitions.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, readConfig, resolveAppEntry } from '../lib/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PORT = Number(process.env.PORT || 3939);
export const TUNNEL = process.argv.includes('--tunnel');
export const HOST = process.env.HOST || (TUNNEL ? '127.0.0.1' : '0.0.0.0');
export const EDITORS = Object.values(agentDefinitions).filter(entry => entry.ui?.cdp).map(({ id, name, ui: { cdp } }) => ({
  app: id, name,
  url: (process.env[cdp.url] || `http://127.0.0.1:${process.platform === 'win32' && process.env[cdp.port] || cdp.defaultPort}`).replace(/\/$/, ''),
}));
const editorUrl = app => EDITORS.find(editor => editor.app === app).url;
export const CDP_URL = editorUrl('cursor');
export const DEVIN_CDP_URL = editorUrl('devin');
export const CODEX_CDP_URL = editorUrl('codex');
export const OPENCODE_URL = (process.env.OPENCODE_URL || 'http://127.0.0.1:4096').replace(/\/$/, '');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const APP_DIR = path.join(__dirname, '..', 'app');

export const loadConfig = readConfig;

export const CONFIG = loadConfig();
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
