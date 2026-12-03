import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [candidate, input] = process.argv.slice(2);
const home = os.homedir();
assert(path.isAbsolute(candidate) && path.isAbsolute(input));
assert(path.basename(home).startsWith('.test-final-'));
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
let source = fs.readFileSync(input, 'utf8');
if (path.basename(input) === 'fusion-provider.test.mjs') {
  const end = source.indexOf("test('Codex App Server");
  const helpers = source.indexOf('async function prepareWork(', end);
  const endHelpers = source.indexOf('const device = addDevice(', helpers);
  assert(end > 0 && helpers > end && endHelpers > helpers);
  source = (source.slice(0, end) + source.slice(helpers, endHelpers))
    .replace("const ledger = path.join(home, 'tasks');", 'const ledger = process.env.RA_MCP_TASKS_DIR;')
    .replace("const importRoot = file => import('../../' + file);",
      'const importRoot = file => import(' + JSON.stringify(pathToFileURL(candidate + '/').href) + ' + file);')
    .replace("const { addDevice, saveConfig } = await importRoot('lib/auth.mjs');", 'fusionState.initialize();');
}
source = source.replace(/(['"])\.\.\/\.\.\/\.\.\/((?:server|lib)\/[^'"]+)\1/g,
  (_match, _quote, suffix) => JSON.stringify(pathToFileURL(path.join(candidate, suffix)).href));
source = source.replace("const load = file => import('../../' + file);",
  'const load = file => import(' + JSON.stringify(pathToFileURL(candidate + '/').href) + ' + file);')
  .replace("const { addDevice } = await load('lib/auth.mjs');", '');
source = source.replace("assert(os.homedir().startsWith(import.meta.dirname + '/.test-'));", 'assert.equal(os.homedir(), import.meta.dirname);');
source = source.replace("assert(home.startsWith(import.meta.dirname + '/.test-'));", 'assert.equal(home, import.meta.dirname);')
  .replace("const taskDirectory = path.join(home, '.agent-remote', 'ra-mcp-tasks-v1');", 'const taskDirectory = process.env.RA_MCP_TASKS_DIR;')
  .replaceAll("path.join(home, '.agent-remote', 'ra-mcp-tasks-v1'", 'path.join(process.env.RA_MCP_TASKS_DIR')
  .replace("assert.equal(request.origin, 'http://127.0.0.1:4096');", 'assert.equal(request.origin, process.env.OPENCODE_URL);');
source = source.replace(/\nconst \{ addDevice \} = await import\(["'][^"']+\/lib\/auth\.mjs["']\);/, '')
  .replace(/generateKeyPairSync, |, generateKeyPairSync/g, '')
  .replace(/\nconst key = generateKeyPairSync[^\n]+;/, '')
  .replace(/addDevice\('[^']+', \{ publicKey: (?:key|generateKeyPairSync[\s\S]*?\.toString\('base64url'\)) \}\)\.device/g,
    'globalThis[Symbol.for("ra.final-fixture.owner")]');
assert(!/addDevice|generateKeyPairSync/.test(source));
const guards = `
import { registerHooks as registerFinalGuards } from 'node:module';
globalThis[Symbol.for('ra.final-fixture.owner')] = { id: 'mock-owner' };
registerFinalGuards({ load(url, context, next) {
  const module = next(url, context);
  const patch = (update) => ({ ...module, source: update(String(module.source)) });
  if (url.endsWith('/lib/auth.mjs')) return patch(source => source
    .replace('export function urlKey() {', 'export function urlKey() { throw new Error("QA forbids URL credentials");')
    .replace("crypto.createHash('sha256').update(urlKey()).digest().subarray(0, 8).toString('hex')", "'mock-computer'")
    .replace("readJson('devices.json', []).filter(d => d.publicKey)", "[globalThis[Symbol.for('ra.final-fixture.owner')]]"));
  if (url.endsWith('/lib/notify.mjs')) return patch(source => source
    .replace('const keys = vapid();', 'const keys = { publicKey: null };')
    .replace(/webpush\\.setVapidDetails\\([^\\n]+\\);/, ''));
  return module;
} });
globalThis.fetch = () => { throw Error('QA fixture forbids network'); };
globalThis.WebSocket = class { constructor() { throw Error('QA fixture forbids live CDP'); } };
`;
if (path.basename(input) === 'transport-replay.test.mjs') {
  source = source.replace(/\/server\/integrations\/ra-mcp\/native-task-adapter\.mjs(?=";)/, '/server/drivers/codex/task/task-native.mjs');
  // The frozen transport replay supplies its own fake device through deps.
}
const fixture = path.join(home, 'frozen-replay.mjs');
const preload = path.join(home, 'fixture-guards.mjs');
fs.writeFileSync(preload, guards, { mode: 0o600, flag: 'wx' });
fs.writeFileSync(fixture, source, { mode: 0o600, flag: 'wx' });
await import(pathToFileURL(preload));
await import(pathToFileURL(fixture));
