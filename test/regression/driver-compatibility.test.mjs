import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { ClaudeState } from '../../server/drivers/claude/state.mjs';
import { claudeSdkCompatibility } from '../../server/drivers/claude/compatibility.mjs';
import { CodexClient } from '../../server/drivers/codex/app-server/client.mjs';
import { OpenCodeClient } from '../../server/drivers/opencode/client.mjs';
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

test('Devin identifies a renamed submit handler on the bound shared ACP composer', () => {
  const data = readPage('devin', { devinClient: () => ({ listedSessions() {}, tryGetAcpSingleton: wouldWrite }),
    devinLegacy: () => null, devinSessionRecord: () => ({ providerId: 'devin-cli' }),
    devinNativeSubmission: (thread, exact, inspect) => {
      assert.deepEqual([thread, exact, inspect], ['fixture', true, true]);
      return { props: { renamedSubmit: wouldWrite, onEnqueue: wouldWrite } };
    },
    devinSessionHandle: () => null });
  const result = compatibilitySnapshot('devin', 'devin:cdp', data);
  assert.equal(result.actions.send.status, 'unsupported');
  assert.equal(result.actions.send.interface, 'onSubmit');
  assert.equal(result.actions.queue.status, 'supported');
});

test('Codex version and action evidence are independent', () => {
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

test('Codex RPC compatibility observes existing reads and identifies an explicit missing method', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const client = new CodexClient();
  const calls = [];
  const replies = new Map([
    ['initialize', { result: { userAgent: 'codex_cli_rs/6.7.8 (fixture)' } }],
    ['thread/list', { result: { renamedData: [] } }],
    ['model/list', { error: { code: -32601, message: 'fixture private details' } }],
  ]);
  client.write = ({ id, method }) => {
    calls.push(method);
    queueMicrotask(() => client.receive({ id, ...replies.get(method) }));
  };
  await client.request('initialize');
  await client.request('thread/list');
  await assert.rejects(client.request('model/list'), { code: -32601 });

  const result = client.compatibilityProbe.snapshot();
  assert.equal(result.versions.cli, '6.7.8');
  assert.equal(result.version_status, 'unverified');
  assert.equal(result.actions.list_sessions.status, 'degraded');
  assert.equal(result.actions.list_sessions.reason, 'native_interface_changed');
  assert.equal(result.actions.read_settings.status, 'unsupported');
  assert.equal(result.actions.read_settings.interface, 'model/list');
  assert.deepEqual(calls, ['initialize', 'thread/list', 'model/list']);
  assert(warnings.mock.calls.some(call => call.arguments[0].includes('read_settings=native_interface_missing')));
  assert(warnings.mock.calls.every(call => !call.arguments[0].includes('private details')));

  replies.set('thread/list', { result: { data: [{ id: 'fixture-thread' }] } });
  await client.request('thread/list');
  assert.equal(client.compatibilityProbe.snapshot().actions.list_sessions.status, 'supported');
});

test('OpenCode observes broken GET endpoints without POST and retains ordinary read errors', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const replies = new Map([
    ['/global/health', () => Response.json({ healthy: true, version: '1.15.5' })],
    ['/global/event', () => new Response('', { headers: { 'content-type': 'application/json' } })],
    ['/experimental/session', () => Response.json([])],
    ['/config/providers', () => Response.json({ renamedProviders: [] })],
    ['/permission', () => new Response('fixture private details', { status: 404 })],
    ['/question', () => Response.json([])],
  ]);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    return replies.get(url.pathname)();
  });
  const client = new OpenCodeClient('http://opencode.test');
  await client.health();
  await client.request('/global/event', { response: true });
  await client.sessions();
  await client.request('/config/providers');
  await assert.rejects(client.request('/permission'), { status: 404 });
  await client.request('/question');

  const result = client.compatibilityProbe.snapshot();
  assert.equal(result.versions.application, '1.15.5');
  assert.equal(result.version_status, 'unverified');
  assert.equal(result.actions.list_sessions.status, 'supported');
  assert.equal(result.actions.read_settings.status, 'degraded');
  assert.equal(result.actions.approve.status, 'unsupported');
  assert.equal(result.actions.send.interface, '/global/event');
  assert.equal(fetch.mock.callCount(), replies.size);
  assert(warnings.mock.calls.some(call => /approve=native_interface_missing/.test(call.arguments[0])));
  assert(warnings.mock.calls.every(call => !call.arguments[0].includes('private details')));

  replies.set('/permission', () => Response.json([]));
  await client.request('/permission');
  assert.equal(client.compatibilityProbe.snapshot().actions.approve.status, 'degraded');
  assert.equal(client.compatibilityProbe.snapshot().actions.approve.interface, '/global/event');
});

test('Claude probes only its selected launcher and SDK exports without creating a query', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const readVersion = t.mock.fn(async () => '2.2.5');
  const launcher = '/fixture/selected-claude';
  const state = new ClaudeState({
    loadSdk: async () => ({ sdk: { query: wouldWrite, listSessions() {}, getSessionMessages() {},
      renamedRename: wouldWrite }, version: '1.2.3', bundledCliVersion: '2.2.2' }),
    executable: async () => ({ pathToClaudeCodeExecutable: launcher, protected: true }),
    readAuth: async () => ({ state: 'ready' }),
    readVersion,
  });
  const [{ compatibility }, next] = await Promise.all([state.probe(), state.probe()]);
  assert.equal(readVersion.mock.callCount(), 1);
  assert.deepEqual(readVersion.mock.calls[0].arguments, [launcher]);
  assert.equal(next.compatibility, compatibility);
  assert.equal(compatibility.versions.cli, '2.2.5');
  assert.equal(compatibility.versions.bundled_cli, '2.2.2');
  assert.equal(compatibility.actions.send.status, 'supported');
  assert.equal(compatibility.actions.manage_session.status, 'unsupported');
  assert.equal(compatibility.actions.cancel.status, 'degraded');
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(warnings.mock.calls[0].arguments[0], /manage_session=native_interface_missing/);
});

test('Claude missing SDK export and legacy interruption degrade independently without invoking controls', t => {
  t.mock.method(console, 'warn', () => {});
  const probe = claudeSdkCompatibility();
  probe.runtime({ version: '0.3.334', missingApis: ['query'] }, '2.1.334');
  assert.equal(probe.snapshot().actions.send.status, 'unsupported');
  assert.equal(probe.snapshot().actions.send.interface, 'query');
  const handle = { close: wouldWrite, interrupt: wouldWrite, initializationResult: wouldWrite, renamedSetModel: wouldWrite };
  probe.query(handle);
  probe.init({ capabilities: [] }, handle);
  assert.equal(probe.snapshot().actions.cancel.reason, 'native_interrupt_receipt_unavailable');
  assert.equal(probe.snapshot().actions.write_settings.status, 'unsupported');
  probe.init({ capabilities: ['interrupt_receipt_v1'], claude_code_version: '2.1.334' }, handle);
  assert.equal(probe.snapshot().actions.cancel.status, 'supported');
  assert.deepEqual(probe.snapshot().verified_actions, ['cancel']);
});
