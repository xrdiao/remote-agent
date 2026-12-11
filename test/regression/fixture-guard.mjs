import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
assert(path.basename(homedir()).startsWith('.test-'));
const candidate = process.env.RA_QA_CANDIDATE;
const runtime = pathToFileURL(path.resolve(process.env.RA_QA_FIXTURE_ROOT) + '/').href;
const authUrl = pathToFileURL(path.join(candidate, 'lib/auth.mjs')).href;
const pushUrl = pathToFileURL(path.join(candidate, 'lib/notify.mjs')).href;
const state = { devices: [] };
globalThis[Symbol.for('ra.final-integrated.fixture')] = state;
const ref = "globalThis[Symbol.for('ra.final-integrated.fixture')]";

function replaceOnce(source, from, to) {
  assert.equal(source.split(from).length, 2, 'fixture guard seam changed');
  return source.replace(from, to);
}

registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url === authUrl) {
    let source = replaceOnce(String(loaded.source), 'export function urlKey() {',
      'export function urlKey() { throw new Error("Offline QA forbids URL credentials");');
    source = replaceOnce(source, "crypto.createHash('sha256').update(urlKey()).digest().subarray(0, 8).toString('hex')",
      '"mock-computer"');
    source = replaceOnce(source, "const readDeviceRecords = () => readJson('devices.json', []);",
      'const readDeviceRecords = () => ' + ref + '.devices.slice();');
    source = replaceOnce(source, 'export function addDevice(name, group = {}) {',
      `export function addDevice(name) {
  const id = "mock-device-" + (${ref}.devices.length + 1);
  const device = { id, name, groupId: id, groupName: name, created: Date.now(), verifiedAt: Date.now(), publicKey: true };
  ${ref}.devices.push(device);
  return { device };
}
function addDeviceFrozen(name, group = {}) {`);
    return { ...loaded, source };
  }
  if (url === pushUrl) {
    let source = replaceOnce(String(loaded.source), 'function vapid() {',
      'function vapid() { throw new Error("Offline QA forbids VAPID credentials");');
    source = replaceOnce(source, 'const keys = vapid();', 'const keys = { publicKey: null };');
    const initialization = source.match(/^webpush\.setVapidDetails\([^\n]+\);$/m);
    assert(initialization);
    source = replaceOnce(source, initialization[0], '');
    return { ...loaded, source };
  }
  if (!url.startsWith(runtime) || !url.endsWith('.test.mjs')) return loaded;
  const source = String(loaded.source);
  if (!source.includes('generateKeyPairSync')) return loaded;
  const imported = /import \{ ([^}]+) \} from 'node:crypto';/.exec(source);
  assert(imported);
  const imports = imported[1].split(', ').filter(name => name !== 'generateKeyPairSync');
  const inertIdentity = 'const generateKeyPairSync = () => ({ publicKey: { export: () => Buffer.from("offline-fixture") } });';
  const header = imports.length ? `import { ${imports.join(', ')} } from 'node:crypto';\n` : '';
  return { ...loaded, source: replaceOnce(source, imported[0], header + inertIdentity) };
} });

globalThis.fetch = () => { throw Error('Offline QA forbids network'); };
globalThis.WebSocket = class { constructor() { throw Error('Offline QA forbids live CDP'); } };
