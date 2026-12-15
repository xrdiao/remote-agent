import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, request } from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { addDevice, DATA_DIR } from '../../lib/auth.mjs';

const project = fs.mkdtempSync(path.join(process.env.RA_MCP_TEST_ROOT, 'closeout-project-'));
const thread = 'closeout-native-thread';
const speed = [{ id: null, label: 'Standard', checked: true }, { id: 'priority', label: 'Fast', checked: false }];
const speedPayload = { kind: 'fast', items: speed.map((item, i) => ({ ...item, value: i ? 'priority' : 'default' })),
  fast: { items: speed, on: false }, model: 'Fixture' };
const updates = [];
const assertSession = binding => {
  assert.equal(binding.threadId, thread);
  if (binding.projectPath !== undefined) assert.equal(binding.projectPath, project);
};
const readSettings = binding => {
  assertSession(binding);
  return { ...speedPayload, selection: binding.windowId };
};
const updateSettings = (binding, args) => {
  assertSession(binding);
  const selected = nativeSettingChoice(args.kind, speedPayload.items, args.value);
  updates.push([binding.windowId, selected.value]);
  return { ...readSettings(binding), state: 'CONFIRMED' };
};
let windows = [];
let windowLookups = 0;
const windowFixture = app => ({ readSettings, updateSettings, listSessions() {
  windowLookups++;
  return { sessions: windows.map(windowId => ({ app, windowId, threadId: thread, projectPath: project })) };
} });
const fixtureKey = Symbol.for('ra.closeout.session.fixture');
globalThis[fixtureKey] = {
  codex: { readSettings, updateSettings, readQueue: binding => ({ window_id: binding.windowId, queued: [] }) },
  cursor: windowFixture('cursor'),
  devin: windowFixture('devin'),
  claude: { readSettings },
};
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/server/agents/registry.mjs')) return loaded;
  const seam = 'defineTaskAdapter(binding.task, task.capabilities)';
  const source = String(loaded.source);
  assert(source.includes(seam));
  return { ...loaded, source: source.replace(seam,
    'defineTaskAdapter({ ...binding.task, ...globalThis[Symbol.for("ra.closeout.session.fixture")][id] }, task.capabilities)') };
} });
const { enrollFixture } = await import('./fixtures/hub-enrollment.mjs');
const { nativeSettingChoice } = await import('../../server/agent/setting-feedback.mjs');
const { inspectCodexTaskSettings, preflightCodexCreate } = await import('../../server/drivers/codex/task/task-settings.mjs');
const { dispatchCompact, relayToolDefinitions } = await import('../../server/integrations/ra-mcp/compact.mjs');
const { DISCOVERY_META } = await import('../../server/integrations/ra-mcp/protocol.mjs');
const { phoneNames } = await import('../../server/integrations/ra-mcp/schemas.mjs');
const { configuredMcpPhones, createRemoteMcpServer, mcpPhonesDiagnostic } = await import('../../server/integrations/ra-mcp/server.mjs');
const { dispatchHubFrame, hubAdapterCapabilities } = await import('../../server/integrations/ra-mcp/hub-adapter.mjs');
const { createHubRouter } = await import('../../server/hub/router.mjs');
const { openHubStore } = await import('../../server/hub/storage.mjs');
const { hubKeyPair } = await import('../../server/hub/protocol.mjs');
const { REQUEST_BINDING_DIR } = await import('../../server/core/operation-archive.mjs');

const control = 'Bearer synthetic-control';
const read = 'Bearer synthetic-read';
const enums = tools => Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema.properties.action.enum]));
const phoneCount = listed => Object.values(listed).flat().filter(name => phoneNames.has(name)).length;

test('phone catalog follows boolean mcp.phones and stays out of an unconfigured directory', () => {
  assert.equal(configuredMcpPhones(undefined), false);
  assert.equal(configuredMcpPhones({}), false);
  assert.equal(configuredMcpPhones({ mcp: { publicUrl: 'https://example.test' } }), false);
  assert.equal(configuredMcpPhones({ mcp: { phones: false } }), false);
  assert.equal(configuredMcpPhones({ mcp: { phones: true } }), true);
  const secret = 'phone-secret-value';
  const notes = [];
  for (const phones of [secret, 1, null, { enabled: true }]) {
    assert.equal(configuredMcpPhones({ mcp: { phones } }, notes.push.bind(notes)), false);
  }
  assert.deepEqual(notes, [mcpPhonesDiagnostic, mcpPhonesDiagnostic, mcpPhonesDiagnostic, mcpPhonesDiagnostic]);
  assert.equal(mcpPhonesDiagnostic.includes(secret), false);
  assert.equal(configuredMcpPhones({ mcp: { phones: false } }, notes.push.bind(notes)), false);
  assert.equal(notes.length, 4);
  assert.equal(phoneNames.size, 8);
  const plain = enums(relayToolDefinitions(false, false));
  const events = enums(relayToolDefinitions(true, false));
  const phones = enums(relayToolDefinitions(false, true));
  const both = enums(relayToolDefinitions(true, true));
  assert.ok(plain.ra_read.includes('computer_observe') && plain.ra_control.includes('computer_act'));
  assert.deepEqual([plain.ra_read.length, plain.ra_control.length], [25, 32]);
  assert.deepEqual([events.ra_read.length, events.ra_control.length], [27, 33]);
  assert.deepEqual([phones.ra_read.length, phones.ra_control.length], [29, 36]);
  assert.deepEqual([both.ra_read.length, both.ra_control.length], [31, 37]);
  for (const catalog of [plain, events, phones, both]) {
    assert(catalog.ra_read.includes('list_nodes'));
    assert(catalog.ra_control.includes('patch_file'));
    assert(catalog.ra_control.includes('feedback'));
    assert(catalog.ra_read.includes('get_feedback_batch'));
    assert(!catalog.ra_control.includes('get_feedback_batch'));
    assert(!catalog.ra_read.includes('patch_file'));
    assert(catalog.ra_read.includes('fusion_status'));
    assert(catalog.ra_control.includes('fusion_submit'));
    assert(catalog.ra_control.includes('fusion_update'));
  }
  assert.equal(phoneCount(events), 0);
  assert.equal(phoneCount(both), 8);
});

async function startFixture(t, options = {}) {
  const server = createServer((req, res) => void mcp.handle(req, res, new URL(req.url, issuer)));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const issuer = 'http://127.0.0.1:' + server.address().port;
  const url = new URL('/mcp', issuer);
  const auth = {
    issuer,
    token(req) {
      const scope = { [read]: 'ra:read', [control]: 'ra:read ra:control' }[req.headers.authorization];
      return scope && { scope, device: { id: 'synthetic-device' }, client: 'synthetic-client' };
    },
  };
  const mcp = createRemoteMcpServer(issuer, { auth, diagnostics: false, events: null, ...options });
  t.after(async () => {
    mcp.close();
    await new Promise(resolve => server.close(resolve));
  });
  return url;
}

function rpcClient(url, authorization = control) {
  let id = 0;
  return (method, params) => new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(authorization && { authorization }),
    } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200);
          const message = JSON.parse(text);
          assert.equal(message.error, undefined, text);
          resolve(message.result);
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  });
}

async function assertHiddenPhoneCatalog(t, options) {
  const client = rpcClient(await startFixture(t, options));
  const listed = await client('tools/list', {});
  const fromList = enums(listed.tools);
  const guide = toolPayload(await client('tools/call', {
    name: 'rd_read', arguments: { action: 'describe', params: {} },
  }));
  assert.equal(phoneCount(fromList), 0);
  assert.deepEqual([fromList.rd_read.length, fromList.rd_control.length], [25, 32]);
  assert(fromList.rd_read.includes('list_nodes'));
  assert(fromList.rd_control.includes('patch_file'));
  assert.equal(guide.catalog.action_catalog_sha256, listed._meta[DISCOVERY_META].action_catalog_sha256);
  for (const row of guide.quick_start)
    assert(fromList[row.tool].includes(row.action), row.action);
  assert.equal(toolPayload(await client('tools/call', {
    name: 'rd_read', arguments: { action: 'describe', params: { action: 'list_phones', detail: true } },
  })).error, 'unknown_action');
}

test('omitted, false and invalid phone settings keep tools/list and describe consistent', async t => {
  await assertHiddenPhoneCatalog(t);
  for (const phones of [false, 'true']) {
    const phoneEnabled = configuredMcpPhones({ mcp: { phones } }, () => {});
    await assertHiddenPhoneCatalog(t, { phoneEnabled });
  }
});

test('enabled phones stay on the same scopes and the same describe catalog', async t => {
  const phoneEnabled = configuredMcpPhones({ mcp: { phones: true } });
  const url = await startFixture(t, { phoneEnabled });
  const client = rpcClient(url);
  const readonly = rpcClient(url, read);
  const listed = await client('tools/list', {});
  const fromList = enums(listed.tools);
  assert.equal(phoneCount(fromList), 8);
  assert.deepEqual((await readonly('tools/list', {})).tools.map(tool => tool.name), ['rd_read']);
  const guide = toolPayload(await client('tools/call', {
    name: 'rd_read', arguments: { action: 'describe', params: { action: 'phone_observe', detail: true } },
  }));
  assert.equal(guide.action, 'phone_observe');
  assert.equal(guide.catalog.action_catalog_sha256, listed._meta[DISCOVERY_META].action_catalog_sha256);
  const denied = await readonly('tools/call', {
    name: 'rd_control', arguments: { action: 'phone_act', params: { phone_id: '1234abcd', steps: [{ action: 'home' }] } },
  });
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied._meta), /insufficient_scope/);
});

const { device } = addDevice('isolated closeout device');
const access = { device, scope: 'ra:read ra:control', client: 'closeout-fixture' };
const address = { app: 'codex', thread_id: thread, project_path: project };
const settings = { ...address, view: 'settings', kind: 'fast' };
const call = (name, action, params) => dispatchCompact(access, name, { action, params }).then(toolPayload);

test('public session reads resolve the declared backend and project-addressed routes', async () => {
  const value = await call('ra_read', 'read_session', settings);
  assert.equal(value.selection, 'backend');
  assert.deepEqual(value.items, speedPayload.items);
  assert.deepEqual(value.fast, { on: false });
  const unchanged = await call('ra_read', 'read_session', { ...settings, window_id: 'backend', if_version: value.version });
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(speedPayload.fast.items, speed);
  assert.equal((await call('ra_read', 'read_session', { ...settings, app: 'claude' })).kind, 'fast');
  assert.equal((await call('ra_read', 'read_session', { ...address, view: 'queue' })).window_id, 'backend');
  const description = await call('ra_read', 'describe', { action: 'read_session', detail: true });
  assert(description.inputSchema.oneOf.some(branch => branch.not?.required.includes('window_id')
    && branch.properties.app.enum.includes('codex')));
});

test('settings errors preserve intent and a bound FAILED write remains recoverable', async () => {
  const badRead = await call('ra_read', 'read_session', { ...settings, limit: 2 });
  assert.equal(badRead.error, 'invalid_view');
  assert.deepEqual(badRead.example.params, settings);
  const setting = { ...address, kind: 'fast', value: 'unadvertised', client_request_id: 'closeout-failed-setting' };
  const missingId = await call('ra_control', 'set_session_setting', { ...setting, client_request_id: '' });
  assert.equal(missingId.error, 'invalid_client_request_id');
  assert.equal(missingId.example.params.value, setting.value);
  assert.equal(missingId.example.params.thread_id, thread);
  const failed = await call('ra_control', 'set_session_setting', setting);
  assert.equal(failed.error, 'native_setting_not_available');
  assert.equal(failed.state, 'FAILED');
  assert.deepEqual(failed.setting_feedback.available_values, ['default', 'priority']);
  assert.deepEqual(failed.next_call.arguments.params, { ...settings, window_id: 'backend' });
  const replay = await call('ra_control', 'set_session_setting', { ...setting, window_id: 'backend' });
  assert.equal(replay.operation_id, failed.operation_id);
  const conflict = await call('ra_control', 'set_session_setting', { ...setting, value: 'default' });
  assert.equal(conflict.error, 'operation_id_conflict');
  assert.equal(conflict.operation_id, failed.operation_id);
  const recovered = await call('ra_read', 'operation_status', { action: 'set_session_setting', client_request_id: setting.client_request_id });
  assert.equal(recovered.operation_id, failed.operation_id);
  assert.equal(recovered.state, 'FAILED');
  const ok = await call('ra_control', 'set_session_setting', { ...setting, value: 'standard', client_request_id: 'closeout-standard' });
  assert.equal(ok.state, 'CONFIRMED');
  assert.deepEqual(updates.at(-1), ['backend', 'default']);
  assert.deepEqual(ok.result.fast, { on: false });
});

test('the Cursor backend resolves its canonical address and rejects a retired window', async () => {
  const cursor = { ...settings, app: 'cursor' };
  windows = ['backend', 'window-41'];
  assert.equal((await call('ra_read', 'read_session', cursor)).selection, 'backend');
  assert.equal((await call('ra_read', 'read_session', { ...cursor, window_id: 'backend' })).selection, 'backend');
  const retired = await call('ra_read', 'read_session', { ...cursor, window_id: 'window-41' });
  assert(retired.error, JSON.stringify(retired));
});

async function settingsHub(t) {
  const store = openHubStore(fs.mkdtempSync(path.join(project, 'hub-')), { initialize: true });
  t.after(() => store.close());
  const computer_id = 'b'.repeat(16);
  const source = { id: 'a'.repeat(16), key: hubKeyPair().publicKey };
  for (const [id, key] of [[computer_id, hubKeyPair().publicKey], [source.id, source.key]]) {
    const result = await enrollFixture(store,'node',id,{alias:'node-'+id,inbound:'control',can_control_peers:true},{key,label:'fixture'});
    assert.equal(result.state, 'approved');
  }
  await store.setNode(source.id, { peer_targets: [computer_id] });
  const principal = await enrollFixture(store,'agent',access.client,{scope:'control',targets:[computer_id]},{label:'fixture',scope:access.scope});
  const hubAccess = { ...access, device: { id: principal.id } };
  const authorized = () => true;
  const peer = { busy: () => false, capabilities: hubAdapterCapabilities, peerInvocation: true,
    request(frame, actor) {
      const operationOwner = actor.kind === 'peer' ? actor.client : undefined;
      return dispatchHubFrame(frame, { access: operationOwner ? { ...access, client: operationOwner, scope: actor.scope } : access,
        authorized, operationOwner });
    } };
  const router = createHubRouter(store, () => peer);
  const invoke = (tool, action, params) => router.dispatch(hubAccess, tool, { action, params, target: computer_id }, { authorized }).then(toolPayload);
  const forward = (tool, action, params) => router.dispatchPeer(source, { tool, action, params, computer_id, task_scope: 'ra:read ra:control' }, authorized).then(toolPayload);
  return { store, computer_id, principalId: principal.id, invoke, forward };
}

test('Hub journal and target binding use the same canonical session address', async t => {
  const { store, computer_id, principalId, invoke: hubCall } = await settingsHub(t);
  const invoke = (action, params, tool = 'ra_control') => hubCall(tool, action, params);

  for (const params of [address, { app: 'codex', thread_id: thread }, { app: 'cursor', thread_id: thread }]) {
    windows = ['backend'];
    const write = { ...params, kind: 'fast', value: 'Standard', client_request_id: `hub-${params.app}-${Boolean(params.project_path)}` };
    const count = updates.length;
    const original = await invoke('set_session_setting', { ...write, window_id: 'backend' });
    assert.equal(original.state, 'CONFIRMED', JSON.stringify(original));
    assert.equal((await invoke('set_session_setting', write)).operation_id, original.operation_id);
    assert.equal(updates.length, count + 1);
    assert.equal((await invoke('operation_status', { action: 'set_session_setting', client_request_id: write.client_request_id }, 'ra_read'))
      .operation_id, original.operation_id);
  }
  windows = ['backend', 'window-41'];
  const count = updates.length;
  const retired = await invoke('set_session_setting', { app: 'cursor', thread_id: thread, project_path: project,
    window_id: 'window-41', kind: 'fast', value: 'Standard', client_request_id: 'hub-retired-window' });
  assert(retired.error, JSON.stringify(retired));
  assert.equal(updates.length, count);
  const rejected = await store.findOperation(computer_id, principalId, 'set_session_setting', undefined, 'hub-retired-window');
  assert.equal(rejected.op, retired.operation_id);
  const receipt = await invoke('operation_status', { action: 'set_session_setting', client_request_id: 'hub-retired-window' }, 'ra_read');
  assert.deepEqual([receipt.operation_id, receipt.state, receipt.error], [retired.operation_id, 'FAILED', retired.error]);
  assert.equal(updates.length, count);
});

async function replayBoundSetting(invoke, args) {
  windows = ['backend'];
  const previous = updates.length;
  const write = params => invoke('ra_control', 'set_session_setting', params);
  const original = await write(args);
  assert.equal(original.state, 'CONFIRMED', JSON.stringify(original));
  assert.deepEqual(updates.at(-1), ['backend', 'default']);
  const lookups = windowLookups;
  const { window_id, ...implicit } = args;
  for (const inventory of [[], ['backend', 'another-window'], ['another-window']]) {
    windows = inventory;
    const replay = await write(implicit);
    assert.equal(replay.operation_id, original.operation_id, JSON.stringify({ inventory, replay }));
    assert.equal(replay.state, 'CONFIRMED');
    assert.equal(replay.result.selection, 'backend');
  }
  for (const change of [{ value: 'priority' }, { app: args.app === 'cursor' ? 'devin' : 'cursor' },
    { thread_id: thread + '-different' }, { window_id: 'another-window' }, { kind: 'model' }]) {
    const conflict = await write({ ...implicit, ...change });
    assert.equal(conflict.error, 'operation_id_conflict', JSON.stringify({ change, conflict }));
  }
  assert.equal((await write({ ...implicit, window_id: 'backend' })).operation_id, original.operation_id);
  const recovered = await invoke('ra_read', 'operation_status', { action: 'set_session_setting', client_request_id: args.client_request_id });
  assert.equal(recovered.operation_id, original.operation_id);
  assert.equal(updates.length, previous + 1);
  assert.equal(windowLookups, lookups);
}

test('direct omitted window replays use the bound address after changes to native listings', async () => {
  await replayBoundSetting(call, { ...address, app: 'cursor', kind: 'fast', value: 'Standard', client_request_id: 'r1-direct' });
});

test('Hub replays keep the original receipt after native ownership changes', async t => {
  const { invoke } = await settingsHub(t);
  await replayBoundSetting(invoke, { ...address, app: 'devin', kind: 'fast', value: 'Standard', client_request_id: 'r1-hub' });
});

test('Hub node caller replays an explicitly bound window as an equivalent implicit address', async t => {
  const { forward } = await settingsHub(t);
  await replayBoundSetting(forward, { app: 'cursor', thread_id: thread, window_id: 'backend', kind: 'fast', value: 'Standard',
    client_request_id: 'r1-peer' });
});

test('an archived binding retains the address and the original FAILED setting receipt', async () => {
  const archive = path.join(DATA_DIR, 'ra-mcp-request-ids-archive-v2');
  const archived = () => fs.existsSync(archive) ? fs.readdirSync(archive, { recursive: true }).filter(name => name.length > 64).length : 0;
  const previous = archived();
  windows = ['backend'];
  const args = { ...address, app: 'devin', kind: 'fast', value: 'unadvertised', client_request_id: 'r1-archive' };
  const original = await call('ra_control', 'set_session_setting', args);
  assert.equal(original.state, 'FAILED');
  assert.equal(original.error, 'native_setting_not_available');
  assert.equal(archived(), previous + 1);
  const lookups = windowLookups;
  windows = [];
  const replay = await call('ra_control', 'set_session_setting', args);
  assert.equal(replay.operation_id, original.operation_id, JSON.stringify(replay));
  assert.equal(replay.error, original.error);
  assert.equal((await call('ra_control', 'set_session_setting', { ...args, value: 'default' })).error, 'operation_id_conflict');
  assert.equal(windowLookups, lookups);
});

test('explicit v2 window receipts keep their legacy Hub identity and remain recoverable', async t => {
  const { store, computer_id, principalId, invoke } = await settingsHub(t);
  const args = { ...address, app: 'devin', window_id: 'backend', kind: 'fast', value: 'Standard',
    client_request_id: 'r1-v2-address' };
  const original = await call('ra_control', 'set_session_setting', args);
  assert.equal(original.state, 'CONFIRMED');
  // The v2 binding carried just the UUID and input digest. Its Hub reserved the original params.
  const bindings = fs.readdirSync(REQUEST_BINDING_DIR).map(name => path.join(REQUEST_BINDING_DIR, name));
  const file = bindings.find(name => JSON.parse(fs.readFileSync(name, 'utf8')).id === original.operation_id);
  const { id, fingerprint } = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ id, fingerprint }));
  const legacy = await store.reserve(computer_id, principalId, 'set_session_setting', undefined, args.client_request_id, args, true);
  assert(await store.bindOperation(legacy.row, id));

  const count = updates.length, lookups = windowLookups;
  windows = [];
  for (const replay of [call, invoke]) {
    assert.equal((await replay('ra_control', 'set_session_setting', args)).operation_id, id);
    assert.equal((await replay('ra_control', 'set_session_setting', { ...args, value: 'priority' })).error, 'operation_id_conflict');
    assert.equal((await replay('ra_read', 'operation_status', { action: 'set_session_setting', client_request_id: args.client_request_id }))
      .operation_id, id);
  }
  assert.equal(updates.length, count);
  assert.equal(windowLookups, lookups);
});

test('native settings preview returns selectable values for the requested Codex model', async () => {
  let speedReads = 0;
  const native = {
    readConfig: async cwd => { assert.equal(cwd, project); return { model_provider: 'fixture-provider', model: 'fixture' }; },
    readModels: async provider => {
      assert.equal(provider, 'fixture-provider');
      return [{ id: 'fixture', displayName: 'Fixture', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }];
    },
    readSpeed: async model => { assert.equal(model.id, 'fixture'); speedReads++; return speed; },
  };
  assert.deepEqual(await inspectCodexTaskSettings({ project, model: 'Fixture', effort: 'high', fast: 'Standard' }, native), {
    state: 'available', selection: { model: 'fixture', effort: 'high', fast: 'default' },
    available: { model: ['fixture'], effort: ['high'], fast: ['default', 'priority'] },
  });
  assert.deepEqual((await inspectCodexTaskSettings({ project, model: 'missing', fast: 'Standard' }, native)).setting_feedback,
    { kind: 'model', use_native_value: true, available_values: ['fixture'], available_count: 1 });
  assert.deepEqual((await inspectCodexTaskSettings({ project, model: 'fixture', effort: 'low' }, native)).setting_feedback.available_values, ['high']);
  assert.equal((await inspectCodexTaskSettings({ project, model: 'fixture', fast: 'unspecified' }, native)).setting_feedback.kind, 'fast');
  assert.equal(speedReads, 2);
});

test('new session preflight and existing settings use a unique native value or label', async () => {
  const native = { readConfig: async () => ({ model: 'fixture' }), readModels: async () => [{ id: 'fixture' }], readSpeed: async () => speed };
  for (const fast of ['default', 'Standard', 'standard']) {
    await preflightCodexCreate({ project, fast }, native);
    assert.equal(nativeSettingChoice('fast', speed, fast).id, null);
  }
  const collision = [...speed, { id: 'other', label: 'STANDARD' }];
  await assert.rejects(preflightCodexCreate({ project, fast: 'standard' }, { ...native, readSpeed: async () => collision }),
    { code: 'native_setting_not_available' });
  assert.throws(() => nativeSettingChoice('fast', collision, 'standard'), { code: 'native_setting_not_available' });
  assert.throws(() => nativeSettingChoice('fast', speed, 'stand'), { code: 'native_setting_not_available' });
});
