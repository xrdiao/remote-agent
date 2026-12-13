import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import packageInfo from '../../../package.json' with { type: 'json' };

export const DISCOVERY_META = 'remote-agent/discovery';

export function canonicalObject(_key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
}

export function actionCatalogMetadata(actions, tools) {
  const names = new Set(tools.flatMap(tool => tool.inputSchema?.properties?.action?.enum ?? []));
  const catalog = { tools, actions: actions.filter(action => names.has(action.action)) };
  return {
    api_version: 3,
    action_catalog_sha256: createHash('sha256').update(JSON.stringify(catalog, canonicalObject)).digest('hex'),
  };
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sourceFile = /\.(?:bash|cs|js|mjs|mts|ps1|py)$/;

async function snapshotServerBuild() {
  const files = ['package.json', 'package-lock.json'];
  for (const directory of ['server', 'lib']) {
    for (const file of await readdir(path.join(root, directory), { recursive: true, withFileTypes: true })) {
      if (file.isFile() && sourceFile.test(file.name))
        files.push(path.relative(root, path.join(file.parentPath, file.name)).split(path.sep).join('/'));
    }
  }
  // A source snapshot works for checkout and patch deployments. No Git metadata,
  // machine configuration, application data or PWA resources are needed.
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const digest = createHash('sha256').update(await readFile(path.join(root, file))).digest('hex');
    hash.update(JSON.stringify([file, digest]) + '\n');
  }
  return hash.digest('hex');
}

let build;
export function observeMcpServerBuild() {
  build ??= Promise.all([snapshotServerBuild(),
    readFile(path.join(root, 'ra-release.json'), 'utf8').then(data => JSON.parse(data).commit).catch(() => undefined),
  ]).then(([sha256, commit]) => ({
    package_version: packageInfo.version, source: 'server_source_snapshot', sha256,
    ...(typeof commit === 'string' && /^[a-f0-9]{40,64}$/.test(commit) && { release_commit: commit }),
  }), () => ({ package_version: packageInfo.version, source: 'unavailable', sha256: null }));
  return build;
}
