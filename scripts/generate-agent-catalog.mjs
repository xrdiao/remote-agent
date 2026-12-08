import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { agentCatalogScript } from '../server/agents/definitions.mjs';
import { agentAppearanceAssets, agentAppearanceCss } from '../server/agents/appearance.mjs';

const app = new URL('../app/', import.meta.url);
const version = /const APP_VERSION = 'v(\d+)'/.exec(readFileSync(new URL('js/core.js', app), 'utf8'))?.[1];
writeFileSync(new URL('js/agent-catalog.js', app),
  '// Generated from driver manifests by scripts/generate-agent-catalog.mjs.\n' + agentCatalogScript());
writeFileSync(new URL('css/driver-appearance.css', app), agentAppearanceCss(version));
for (const { name, url } of agentAppearanceAssets(version)) copyFileSync(url, new URL(name, app));
