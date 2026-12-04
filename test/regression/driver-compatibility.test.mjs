import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { compatibilityReport, compatibilitySnapshot, nativeVersion, warnCompatibility } from '../../server/drivers/compatibility.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';

const load = name => readFile(new URL('../../server/drivers/' + name, import.meta.url), 'utf8');
const fragments = await Promise.all(['cursor/page/compatibility.js', 'devin/page/compatibility.js',
  'codex/window/page/compatibility.js', 'shared/page/compatibility.js'].map(load));
const readPage = (app, overrides) => vm.runInNewContext(fragments.join('\n') + '\nagentCompatibility(' + JSON.stringify(app) + ')', {
  window: { vscode: { context: { configuration: () => ({ product: { version: '1.2.3', cursorVersion: '3.4.5' } }) } } },
  doc: { querySelectorAll: () => [] },
  vis: () => true, inItem: () => false, activeThread: () => 'fixture', ITEM_SEL: '',
  cursorPickerProps: () => null, devinPickerProps: () => null, codexPickerProps: () => null,
  agentList: () => [], codexChatRows: () => [], ...overrides,
});
const wouldWrite = () => assert.fail('compatibility probe must never invoke a native mutator');

test('renderer probe reports a renamed Cursor submitter and keeps intact controls visible', () => {
  const data = readPage('cursor', { cursorSessionServices: () => ({
    composer: { createComposer: wouldWrite, cancelChat: wouldWrite,
      composerChatService: { renamedSubmitter: wouldWrite } },
  }) });
  const result = compatibilitySnapshot('cursor', 'cursor:cdp', data);
  assert.equal(result.versions.application, '3.4.5');
  assert.equal(result.version_status, 'unverified');
  assert.equal(result.actions.send.status, 'unsupported');
  assert.equal(result.actions.send.interface, 'submitChatMaybeAbortCurrent');
  assert.equal(result.actions.cancel.status, 'supported');
  assert.equal(result.actions.queue.status, 'degraded');
  const messages = [];
  const log = value => messages.push(value);
  const signature = warnCompatibility('cursor', result, '', log);
  warnCompatibility('cursor', result, signature, log);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /未验证版本.*send=native_interface_missing/);
});

test('Devin without a mounted composer reports degraded and never invokes a handler', () => {
  const data = readPage('devin', { devinClient: () => ({ listedSessions() {}, tryGetAcpSingleton: wouldWrite }),
    devinLegacy: () => null, devinSessionRecord: () => ({ providerId: 'devin-cli' }),
    devinNativeSubmission: () => null, devinSessionHandle: () => null });
  const result = compatibilitySnapshot('devin', 'devin:cdp', data);
  assert.equal(result.actions.list_sessions.status, 'supported');
  assert.equal(result.actions.send.status, 'degraded');
  assert.equal(result.actions.send.reason, 'native_composer_not_observed');
});

test('Codex version credential and action evidence are independent', () => {
  const data = readPage('codex', {
    doc: { querySelectorAll: selector => selector === 'script[src], link[href]'
      ? [{ src: 'https://fixture/openai.chatgpt-26.1021.22027-linux-x64/web.js' }] : [] },
    codexNativeManager: () => ({ getConversation() {}, sendFollowUpMessage: wouldWrite }),
  });
  const result = compatibilitySnapshot('codex', 'codex:cdp', data);
  assert.equal(result.versions.extension, '26.1021.22027');
  assert.deepEqual(result.verified_actions, ['send']);
  assert.equal(result.actions.send.status, 'supported');
  assert.equal(result.actions.approve.status, 'unsupported');
  assert.equal(nativeVersion('cli failed with credentials'), null);
});

test('MCP receives compatibility for legacy reports and preserves dispatch availability', async () => {
  const legacy = { service_available: true, can_create_task: true, sessions: [], actions: {
    send: { available: true, status: 'supported' },
  } };
  const snapshot = compatibilitySnapshot('cursor', 'cursor:cdp', { versions: { application: '3.4.5' }, actions: {
    send: { status: 'degraded', reason: 'native_composer_not_observed' },
  } });
  const routes = createNativeTaskRoutes(() => ({ cursor: { definition: agentDefinitions.cursor,
    task: { probeRuntime: async () => ({ ready: true, legacy, compatibility: [snapshot] }) } } }));
  const { apps: { cursor } } = await routes.discoverNativeApps('fixture', undefined, undefined, ['cursor']);
  assert.deepEqual(cursor.actions, legacy.actions);
  assert.equal(cursor.compatibility.actions.send.status, 'degraded');
  assert.equal(cursor.compatibility.transports[0].version_status, 'unverified');
  const merged = compatibilityReport('cursor', [snapshot, compatibilitySnapshot('cursor', 'cursor:cdp',
    { actions: { send: { status: 'supported', reason: 'native_interface_present' } } })]);
  assert.equal(merged.actions.send.reason, 'native_transport_capabilities_differ');
});
