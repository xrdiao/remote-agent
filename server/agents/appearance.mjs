import { readFileSync } from 'node:fs';
import { agentDefinitions } from './definitions.mjs';

const appearances = Object.values(agentDefinitions).filter(entry => entry.ui?.assets?.length);
const assetUrl = (entry, name) => {
  if (!/^logo-[a-z0-9-]+\.svg$/.test(name)) throw Error('Invalid driver asset: ' + name);
  return new URL('../drivers/' + entry.id + '/appearance/' + name, import.meta.url);
};

export function agentAppearanceCss(version) {
  if (!/^\d+$/.test(version || '')) throw Error('Invalid PWA version');
  return appearances.map(entry => {
    const file = new URL('../drivers/' + entry.id + '/appearance/styles.css', import.meta.url);
    return readFileSync(file, 'utf8').replaceAll('?v=APP_VERSION', '?v=' + version);
  }).join('');
}

export function agentAppearanceAssets(version) {
  return appearances.flatMap(entry => entry.ui.assets.map(name => ({
    name, url: assetUrl(entry, name), ref: entry.ui.versionedIcons ? name + '?v=' + version : name,
  })));
}
