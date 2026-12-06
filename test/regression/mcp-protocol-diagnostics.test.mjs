import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createHubRouter, hubToolDefinitions } from '../../server/hub/router.mjs';
import { catalogActionDescriptions, catalogForTools, compactDefinitions, dispatchCompact, forwardedToolDefinitions } from '../../server/integrations/ra-mcp/compact.mjs';
import { dispatchHubFrame, hubAdapterCapabilities } from '../../server/integrations/ra-mcp/hub-adapter.mjs';
import { actionCatalogMetadata, DISCOVERY_META } from '../../server/integrations/ra-mcp/protocol.mjs';
import { createRemoteMcpServer } from '../../server/integrations/ra-mcp/server.mjs';

const control = 'Bearer synthetic-control';
const read = 'Bearer synthetic-read';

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
          assert.equal(res.headers['mcp-session-id'], undefined);
          const message = JSON.parse(text);
          assert.equal(message.error, undefined, text);
          resolve(message.result);
        } catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.setTimeout(4000, () => req.destroy(Error('fixture_timeout')));
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  });
}

const initialize = (rpc, protocolVersion) => rpc('initialize', {
  protocolVersion, capabilities: {}, clientInfo: { name: 'diagnostics-fixture', version: '1' },
});
const describe = (rpc, params, computer_id) => rpc('tools/call', {
  name: 'ra_read',
  arguments: { action: 'describe', params, ...(computer_id && { computer_id }) },
});

test('Action fingerprint is stable across object key order and changes with schema or tool surface', () => {
  const actions = [{ action: 'read_status', inputSchema: { type: 'object', properties: {} } }];
  const tools = [{ name: 'ra_read', inputSchema: { properties: { action: { enum: ['read_status'] } } } }];
  const baseline = actionCatalogMetadata(actions, tools);
  const reordered = [{ inputSchema: { properties: {}, type: 'object' }, action: 'read_status' }];
  assert.deepEqual(actionCatalogMetadata(reordered, tools), baseline);
  assert.notEqual(actionCatalogMetadata([{ ...actions[0], inputSchema: { type: 'string' } }], tools).action_catalog_sha256,
    baseline.action_catalog_sha256);
  assert.notEqual(actionCatalogMetadata(actions, []).action_catalog_sha256, baseline.action_catalog_sha256);
});

test('catalog fingerprint covers the published describe schema and quick recipes for each tool surface', () => {
  const baseline = catalogForTools(compactDefinitions);
  const descriptions = catalogActionDescriptions(compactDefinitions);
  assert.deepEqual(baseline, actionCatalogMetadata(descriptions, compactDefinitions));
  const schemaChange = structuredClone(descriptions);
  schemaChange.find(row => row.action === 'describe').inputSchema.properties.view.enum.push('example-added-view');
  assert.notEqual(actionCatalogMetadata(schemaChange, compactDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
  const recipeChange = structuredClone(descriptions);
  recipeChange.find(row => row.action === 'describe').quick_start.find(row => row.action === 'grep_files').params.max_matches += 1;
  assert.notEqual(actionCatalogMetadata(recipeChange, compactDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
  const addressingChange = structuredClone(descriptions);
  addressingChange.find(row => row.action === 'describe').guidance += '\nAlternate addressing guidance.';
  assert.notEqual(actionCatalogMetadata(addressingChange, compactDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
  const forwarded = catalogActionDescriptions(forwardedToolDefinitions).find(row => row.action === 'describe');
  assert(!forwarded.inputSchema.properties.action.enum.some(action => /phone|pull_events/.test(action)));
  assert.notEqual(catalogForTools(forwardedToolDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
});

test('Relay HTTP initialize, tools/list and describe expose compatible discovery and build diagnostics', async t => {
  const url = await startFixture(t);
  const client = rpcClient(url);
  const readonly = rpcClient(url, read);
  const init = await initialize(client, '2025-11-25');
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.match(init.instructions, /^This direct Relay connection already selects the computer\. Omit computer_id from the call and its params\./);
  assert.doesNotMatch(init.instructions, /Hub|beside action/);
  const { tools, _meta } = await client('tools/list', {});
  const metadata = _meta[DISCOVERY_META];
  const catalog = { api_version: metadata.api_version, action_catalog_sha256: metadata.action_catalog_sha256 };
  assert.equal(metadata.api_version, 1);
  assert.match(metadata.action_catalog_sha256, /^[a-f0-9]{64}$/);
  assert.match(metadata.server_build.sha256, /^[a-f0-9]{64}$/);
  assert.equal(metadata.server_build.source, 'server_source_snapshot');
  assert.equal(init.serverInfo.version, metadata.server_build.package_version +
    '+sha256.' + metadata.server_build.sha256.slice(0, 12));
  assert.equal(init.capabilities.tools.listChanged, undefined);
  assert.equal(metadata.tool_list_changed_notifications, false);
  assert.doesNotMatch(JSON.stringify(metadata), /synthetic-|127\.0\.0\.1|\/home\/|\/tmp\//);

  const older = await initialize(rpcClient(url, null), '2025-06-18');
  assert.equal(older.protocolVersion, '2025-06-18');
  assert.equal(older.serverInfo.version, init.serverInfo.version);
  assert.notEqual(older.protocolVersion, older.serverInfo.version);

  assert.deepEqual((await readonly('tools/list', {})).tools.map(tool => tool.name), ['ra_read']);
  assert.deepEqual((await readonly('tools/list', {}))._meta[DISCOVERY_META], metadata);
  const index = await describe(client, {});
  assert.deepEqual(JSON.parse(index.content[0].text), index.structuredContent);
  assert.deepEqual(index.structuredContent.catalog, catalog);
  assert.deepEqual(index._meta[DISCOVERY_META], metadata);
  const guide = await describe(client, { view: 'quick' });
  assert.equal(guide.structuredContent.guidance, init.instructions);
  assert.equal(index.structuredContent.guidance, init.instructions);
  assert.deepEqual(guide.structuredContent.quick_start, index.structuredContent.quick_start);
  assert.match(guide.structuredContent.quick_start.find(row => row.action === 'list_devices').goal, /this computer/);
  assert(guide.content[0].text.length < index.content[0].text.length);
  assert.deepEqual(guide.structuredContent.quick_start.find(row => row.action === 'list_tasks').params,
    { response_view: 'agent' });
  assert(!guide.structuredContent.quick_start.some(row => row.action === 'pull_events'));
  const invalidGuide = await describe(client, { view: 'example-misspelling' });
  const descriptor = catalogActionDescriptions(compactDefinitions).find(row => row.action === 'describe');
  assert.deepEqual(invalidGuide.structuredContent.inputSchema, descriptor.inputSchema);
  const receipt = await describe(client, { action: 'operation_status' });
  const controlActions = index.structuredContent.actions.filter(row => !row.readOnlyHint && !row.action.startsWith('phone_'));
  assert.deepEqual(receipt.structuredContent.inputSchema.properties.action.enum, controlActions.map(row => row.action));
  for (const tool of tools) {
    assert(tool.description.startsWith(init.instructions.split('\n')[0]));
    assert(!Object.hasOwn(tool.inputSchema.properties, 'computer_id'));
    const actions = index.structuredContent.actions.filter(row => row.readOnlyHint === tool.annotations.readOnlyHint);
    assert.deepEqual(tool.inputSchema.properties.action.enum.filter(name => name !== 'describe'), actions.map(row => row.action));
  }
  const detail = await describe(readonly, { action: 'submit_task' });
  assert.equal(detail.isError, false);
  assert.equal(detail.structuredContent.action, 'submit_task');
  assert.equal(detail.structuredContent.readOnlyHint, false);
  assert.equal(detail.structuredContent.inputSchema.properties.session_policy.default, 'reuse');
  const quick = await describe(readonly, { action: 'submit_task', view: 'quick' });
  assert.equal(quick.structuredContent.examples[0].params.response_view, 'agent');
  for (const field of ['app', 'project_path', 'prompt', 'client_request_id'])
    assert(quick.structuredContent.examples[0].params[field]);
  assert(Buffer.byteLength(JSON.stringify(quick.structuredContent)) < Buffer.byteLength(JSON.stringify(detail.structuredContent)) / 2);
  assert.deepEqual(detail.structuredContent.catalog, catalog);
  assert.deepEqual(detail._meta[DISCOVERY_META], metadata);
  const diagnostics = await describe(readonly, { action: 'read_task_diagnostics' });
  assert.deepEqual(diagnostics.structuredContent.inputSchema.oneOf,
    [{ required: ['task_id'] }, { required: ['operation_id'] }]);
  for (const params of [{}, {
    task_id: '00000000-0000-4000-8000-000000000001', operation_id: '00000000-0000-4000-8000-000000000002',
  }]) {
    const invalid = await readonly('tools/call', {
      name: 'ra_read', arguments: { action: 'read_task_diagnostics', params },
    });
    assert.equal(invalid.structuredContent.error, 'invalid_diagnostic_selector');
  }
  assert.deepEqual((await client('tools/list', {}))._meta[DISCOVERY_META], metadata);
  t.diagnostic(JSON.stringify({ tool_count: tools.length, action_count: index.structuredContent.actions.length,
    api_version: metadata.api_version, list_changed: false }));
});

test('tool errors name the misplaced fields or correct tool without echoing supplied values', async t => {
  const client = rpcClient(await startFixture(t));
  const call = (name, args) => client('tools/call', { name, arguments: args }).then(result => result.structuredContent);
  const params = await call('ra_read', { action: 'read_file', params: { path: 'note.txt', startLine: 'leave out this value' } });
  assert.equal(params.error, 'invalid_args');
  assert.deepEqual(params.fields, ['startLine']);
  assert.equal(params.field_scope, 'params');
  assert.equal(params.inputSchema.properties.start_line.minimum, 1);
  assert.doesNotMatch(JSON.stringify(params), /leave out this value/);
  const envelope = await call('ra_read', { action: 'list_devices', limit: 5 });
  assert.deepEqual(envelope.fields, ['limit']);
  assert.equal(envelope.field_scope, 'arguments');
  assert.equal((await call('ra_read', { action: 'run_command' })).correct_tool, 'ra_control');
  assert.equal((await call('ra_control', { action: 'read_file' })).correct_tool, 'ra_read');
  assert.equal((await call('ra_read', { action: 'no_such_action' })).correct_tool, undefined);
});

test('the direct Relay keeps rejecting the four addressing placements observed in Agent A/B', async t => {
  const client = rpcClient(await startFixture(t));
  const computer_id = 'a'.repeat(16), task_id = '00000000-0000-4000-8000-000000000001';
  const calls = [
    [{ action: 'list_files', params: { path: '.', computer_id } }, 'params'],
    [{ action: 'list_tasks', computer_id, params: { view: 'summary', include_capacity: true, order: 'attention' } }, 'arguments'],
    [{ action: 'get_task', computer_id, params: { task_id } }, 'arguments'],
    [{ action: 'read_task_diagnostics', computer_id, params: { task_id } }, 'arguments'],
  ];
  for (const [args, scope] of calls) {
    const result = await client('tools/call', { name: 'ra_read', arguments: args });
    assert.equal(result.isError, true, args.action);
    assert.equal(result.structuredContent.error, 'invalid_args', args.action);
    assert.deepEqual(result.structuredContent.fields, ['computer_id']);
    assert.equal(result.structuredContent.field_scope, scope);
  }
});

test('Hub HTTP discovery describes the Hub envelope separately from the target Relay catalog', async t => {
  const computerId = 'a'.repeat(16);
  const capabilities = Object.fromEntries(compactDefinitions.map(tool => [tool.name, tool.inputSchema.properties.action.enum]));
  const router = createHubRouter({ computer: id => id === computerId }, id => id === computerId && {
    capabilities, busy: () => false,
    request: async (frame, access) => ({
      result: await dispatchCompact({ ...access, device: { id: 'synthetic-target' } }, frame.tool, frame.arguments),
    }),
  });
  const url = await startFixture(t, { definitions: hubToolDefinitions, dispatch: router.dispatch });
  const client = rpcClient(url);
  const list = await client('tools/list', {});
  const index = await describe(client, {});
  const topMetadata = list._meta[DISCOVERY_META];
  assert.deepEqual(index._meta[DISCOVERY_META], topMetadata);
  assert.deepEqual(JSON.parse(index.content[0].text).actions,
    list.tools.map(tool => ({ tool: tool.name, actions: tool.inputSchema.properties.action.enum })));
  const target = await describe(client, { action: 'list_app_capabilities' }, computerId);
  assert.equal(target.isError, false);
  assert.deepEqual(target._meta[DISCOVERY_META], topMetadata);
  const targetCatalog = target.structuredContent.catalog;
  assert.equal(targetCatalog.api_version, topMetadata.api_version);
  assert.notEqual(targetCatalog.action_catalog_sha256, topMetadata.action_catalog_sha256);
});

test('Hub-wide and targeted discovery use the actual callable surface and return structured success', async t => {
  const computerId = 'a'.repeat(16);
  const router = createHubRouter({ computer: id => id === computerId,
    computers: () => [{ id: computerId, label: 'test target' }] }, id => id === computerId && {
    capabilities: hubAdapterCapabilities, busy: () => false,
    request: (frame, { scope }) => dispatchHubFrame(frame, {
      access: { device: { id: 'fixture-target' }, client: 'fixture-hub', scope }, authorized: () => true,
    }),
  });
  const url = await startFixture(t, { definitions: hubToolDefinitions, dispatch: router.dispatch });
  const client = rpcClient(url);
  const init = await initialize(client, '2025-11-25');
  assert.match(init.instructions, /^This Hub can address multiple computers\./);
  assert.match(init.instructions, /Place computer_id beside action and params\./);
  assert.match(init.instructions, /Omit computer_id for Hub-wide list_devices, list_cluster_overview and describe\./);
  for (const tool of (await client('tools/list', {})).tools) {
    assert(tool.description.startsWith(init.instructions.split('\n')[0]));
    assert(Object.hasOwn(tool.inputSchema.properties, 'computer_id'));
  }
  for (const params of [{}, { view: 'quick' }]) {
    const wide = (await describe(client, params)).structuredContent;
    assert.equal(wide.guidance, init.instructions);
    assert.match(wide.quick_start.find(row => row.action === 'list_devices').goal, /Hub computers/);
    const forwarded = (await describe(client, params, computerId)).structuredContent;
    assert.match(forwarded.guidance, /^This catalog describes the computer selected through the Hub\./);
    assert.match(forwarded.guidance, /Place computer_id beside action and params\./);
    assert.doesNotMatch(forwarded.guidance, /Omit computer_id|direct Relay/);
    assert.match(forwarded.quick_start.find(row => row.action === 'list_devices').goal, /selected computer/);
  }
  const list = await client('tools/call', { name: 'ra_read', arguments: { action: 'list_devices' } });
  assert.deepEqual(list.structuredContent, JSON.parse(list.content[0].text));
  assert.equal(list.structuredContent.devices[0].computer_id, computerId);
  const wide = await describe(client, { action: 'read_file' });
  assert.match(wide.structuredContent.inputSchema.properties.path.description, /relative to the paired root/);
  const targeted = await describe(client, {}, computerId);
  assert.equal(targeted.isError, false);
  assert(targeted.structuredContent.actions.some(row => row.action === 'run_command'));
  assert(!targeted.structuredContent.actions.some(row => /phone|pull_events/.test(row.action)));
  assert.deepEqual(targeted.structuredContent.catalog, catalogForTools(forwardedToolDefinitions));
  const readonly = await describe(rpcClient(url, read), { view: 'quick' }, computerId);
  assert(readonly.structuredContent.quick_start.length > 0);
  assert(readonly.structuredContent.quick_start.every(row => row.tool === 'ra_read'));
  assert.equal((await describe(client, { action: 'pull_events' }, computerId)).isError, true);
  const mismatch = await client('tools/call', { name: 'ra_read', arguments: { computer_id: computerId, action: 'run_command' } });
  assert.equal(mismatch.structuredContent.correct_tool, 'ra_control');
  const wrongPlacement = await describe(client, { computer_id: computerId }, computerId);
  assert.equal(wrongPlacement.structuredContent.error, 'invalid_args');
  assert.equal(wrongPlacement.structuredContent.field_scope, 'params');
});
