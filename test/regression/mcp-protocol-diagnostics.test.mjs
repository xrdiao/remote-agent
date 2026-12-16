import { hubKeyPair } from '../../server/hub/protocol.mjs';
import { toolPayload, toolResult } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHubRouter, hubToolDefinitions } from '../../server/hub/router.mjs';
import { catalogActionDescriptions, catalogForTools, compactDefinitions, describeActions, dispatchCompact, forwardedToolDefinitions } from '../../server/integrations/ra-mcp/compact.mjs';
import { hubNativeActions, hubNativeParameterFailure } from '../../server/hub/action-registry.mjs';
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
  name: 'rd_read',
  arguments: { action: 'describe', params, ...(computer_id && { target: computer_id }) },
});

test('Action fingerprint is stable across object key order and changes with schema or tool surface', () => {
  const actions = [{ action: 'read_status', inputSchema: { type: 'object', properties: {} } }];
  const tools = [{ name: 'rd_read', inputSchema: { properties: { action: { enum: ['read_status'] } } } }];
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
  schemaChange.find(row => row.action === 'describe').inputSchema.properties.detail.description += ' Changed contract.';
  assert.notEqual(actionCatalogMetadata(schemaChange, compactDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
  const recipeChange = structuredClone(descriptions);
  recipeChange.find(row => row.action === 'describe').quick_start.find(row => row.action === 'read_file').params.end_line += 1;
  assert.notEqual(actionCatalogMetadata(recipeChange, compactDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
  const addressingChange = structuredClone(descriptions);
  addressingChange.find(row => row.action === 'describe').guidance += '\nAlternate addressing guidance.';
  assert.notEqual(actionCatalogMetadata(addressingChange, compactDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
  const forwarded = catalogActionDescriptions(forwardedToolDefinitions).find(row => row.action === 'describe');
  assert(!forwarded.inputSchema.properties.action.enum.some(action => /phone|pull_events/.test(action)));
  assert.notEqual(catalogForTools(forwardedToolDefinitions).action_catalog_sha256, baseline.action_catalog_sha256);
});

test('MCP distinguishes pending authorization from a valid read-only grant', async t => {
  const url = await startFixture(t);
  for (const auth of [null, 'Bearer expired', read]) {
    const result = await rpcClient(url, auth)('tools/call', { name:'rd_control',
      arguments:{action:'run_command',params:{}} });
    assert.equal(result.isError,true);
    assert.ok(result._meta['mcp/www_authenticate']);
    const error = toolPayload(result);
    assert.equal(error.error,auth === read ? 'insufficient_scope' : 'authentication_required');
    assert.equal(error.next_action,auth === read ? undefined : 'reauthorize');
  }
});

test('Relay HTTP initialize, tools/list and describe expose compatible discovery and build diagnostics', async t => {
  const url = await startFixture(t);
  const client = rpcClient(url);
  const readonly = rpcClient(url, read);
  const init = await initialize(client, '2025-11-25');
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.match(init.instructions, /^This Relay addresses its local computer\./);
  const { tools, _meta } = await client('tools/list', {});
  const metadata = _meta[DISCOVERY_META];
  assert.equal(init.serverInfo.name, 'rallydeck');
  assert.deepEqual(tools.map(t => t.name), ['rd_read', 'rd_control']);
  assert.doesNotMatch(init.instructions + tools.map(t => t.description).join(' '), /\bra_(read|control)\b/);
  const legacy = await client('tools/call', { name: 'ra_read', arguments: { action: 'describe', params: { action: 'submit_task' } } });
  assert.deepEqual(toolPayload(legacy).next_call, { name: 'ra_read', arguments: { action: 'list_app_capabilities' } });
  const catalog = { api_version: metadata.api_version, action_catalog_sha256: metadata.action_catalog_sha256 };
  assert.equal(metadata.api_version, 3);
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

  assert.deepEqual((await readonly('tools/list', {})).tools.map(tool => tool.name), ['rd_read']);
  assert.deepEqual((await readonly('tools/list', {}))._meta[DISCOVERY_META], metadata);
  const guide = await describe(client, {});
  assert.equal(Object.hasOwn(guide, 'structuredContent'), false);
  assert.deepEqual(guide.content.map(row => row.type), ['text']);
  assert.deepEqual(toolPayload(guide).catalog, catalog);
  assert.deepEqual(guide._meta[DISCOVERY_META], metadata);
  assert.equal(toolPayload(guide).guidance, init.instructions);
  assert.match(toolPayload(guide).quick_start.find(row => row.action === 'list_devices').goal, /this computer/);
  assert.deepEqual(toolPayload(guide).quick_start.find(row => row.action === 'list_tasks').params,
    { app: 'codex', project_path: '<project path>' });
  assert(!toolPayload(guide).quick_start.some(row => row.action === 'pull_events'));
  assert(!Object.hasOwn(toolPayload(guide), 'actions'));
  const invalidGuide = await describe(client, { detail: true });
  assert.deepEqual(toolPayload(invalidGuide).fields, ['action']);
  const oldView = await describe(client, { view: 'quick' });
  assert.deepEqual(toolPayload(oldView).fields, ['view']);
  const receipt = await describe(client, { action: 'operation_status', detail: true });
  const controlActions = tools.find(tool => tool.name === 'rd_control').inputSchema.properties.action.enum;
  const aliases = toolPayload(receipt).inputSchema.properties.action.enum;
  assert(controlActions.every(action => aliases.includes(action)));
  for (const historical of ['create_task', 'start_task', 'reconcile_operation'])
    assert(aliases.includes(historical) && !controlActions.includes(historical), historical);
  for (const tool of tools) {
    assert(tool.description.startsWith(init.instructions.split('\n')[0]));
    assert.equal(tool.inputSchema.properties.computer_id, undefined);
  }
  assert.equal(toolPayload(await describe(readonly, { action: 'submit_task', detail: true })).error, 'unknown_action');
  const detail = await describe(client, { action: 'submit_task', detail: true });
  assert.equal(detail.isError, false);
  assert.equal(toolPayload(detail).action, 'submit_task');
  assert.equal(toolPayload(detail).readOnlyHint, false);
  assert.equal(toolPayload(detail).inputSchema.properties.session_policy.default, 'reuse');
  const quick = await describe(client, { action: 'submit_task' });
  assert.equal(toolPayload(quick).examples[0].params.response_view, undefined);
  for (const field of ['app', 'project_path', 'prompt', 'client_request_id'])
    assert(toolPayload(quick).examples[0].params[field]);
  assert(Buffer.byteLength(JSON.stringify(toolPayload(quick))) < Buffer.byteLength(JSON.stringify(toolPayload(detail))) / 2);
  assert.deepEqual(toolPayload(detail).catalog, catalog);
  assert.deepEqual(detail._meta[DISCOVERY_META], metadata);
  const diagnostics = await describe(readonly, { action: 'read_task_diagnostics', detail: true });
  assert.equal(toolPayload(diagnostics).status, 'retired');
  assert.equal(toolPayload(diagnostics).replacement, 'get_task');
  const { checkArgs, definitions } = await import('../../server/integrations/ra-mcp/schemas.mjs');
  const definition = definitions.find(tool => tool.name === 'read_task_diagnostics');
  const rawSchema = definition.inputSchema;
  assert.deepEqual(rawSchema.oneOf, [{ required: ['task_id'] }, { required: ['operation_id'] }]);
  for (const params of [{}, {
    task_id: '00000000-0000-4000-8000-000000000001', operation_id: '00000000-0000-4000-8000-000000000002',
  }]) {
    assert.throws(() => checkArgs(definition, params),
      { message: 'invalid_diagnostic_selector' });
  }
  assert.deepEqual((await client('tools/list', {}))._meta[DISCOVERY_META], metadata);
  t.diagnostic(JSON.stringify({ tool_count: tools.length, action_count: tools.reduce((n, tool) => n + tool.inputSchema.properties.action.enum.length, 0),
    api_version: metadata.api_version, list_changed: false }));
});

test('tool errors name the misplaced fields or correct tool without echoing supplied values', async t => {
  const client = rpcClient(await startFixture(t));
  const call = (name, args) => client('tools/call', { name, arguments: args }).then(result => toolPayload(result));
  const params = await call('rd_read', { action: 'read_file', params: { path: 'note.txt', startLine: 'leave out this value' } });
  assert.equal(params.error, 'invalid_args');
  assert.deepEqual(params.fields, ['startLine']);
  assert.equal(params.field_scope, 'params');
  assert.equal(params.action, 'read_file');
  assert.equal(toolPayload(await describe(client, { action: params.action, detail: true })).inputSchema.properties.start_line.minimum, 1);
  assert.doesNotMatch(JSON.stringify(params), /leave out this value/);
  const envelope = await call('rd_read', { action: 'list_devices', limit: 5 });
  assert.deepEqual(envelope.fields, ['limit']);
  assert.equal(envelope.field_scope, 'arguments');
  assert.equal((await call('rd_read', { action: 'run_command' })).correct_tool, 'rd_control');
  assert.equal((await call('rd_control', { action: 'read_file' })).correct_tool, 'rd_read');
  assert.equal((await call('rd_read', { action: 'no_such_action' })).correct_tool, undefined);
  const noHub = await call('rd_read', { action: 'list_devices', computer_id: '1234567890abcdef' });
  assert.equal(noHub.error, 'invalid_args');
  assert.deepEqual(noHub.fields, ['computer_id']);
});

test('standalone Relay rejects explicit cross-node targeting', async t => {
  const client = rpcClient(await startFixture(t));
  const computer_id = 'a'.repeat(16), task_id = '00000000-0000-4000-8000-000000000001';
  const calls = [
    [{ action: 'list_files', params: { path: '.', computer_id } }, 'params'],
    [{ action: 'list_tasks', computer_id, params: {} }, 'arguments'],
    [{ action: 'get_task', computer_id, params: { task_id } }, 'arguments'],
  ];
  for (const [args, scope] of calls) {
    const result = await client('tools/call', { name: 'rd_read', arguments: args });
    assert.equal(result.isError, false, args.action);
    assert.equal(toolPayload(result).error, 'invalid_args', args.action);
    assert.deepEqual(toolPayload(result).fields, ['computer_id']);
    assert.equal(toolPayload(result).field_scope, scope);
  }
});

test('Hub HTTP discovery describes the Hub envelope separately from the target Relay catalog', async t => {
  const computerId = 'a'.repeat(16);
  const capabilities = Object.fromEntries(compactDefinitions.map(tool => [tool.name, tool.inputSchema.properties.action.enum]));
  const hubKeys=hubKeyPair();
  const node = { id: computerId, public: hubKeyPair().publicKey, alias: 'fixture', inbound: 'control', tags: [] };
  const store = { key:()=>({public:hubKeys.publicKey,private:hubKeys.privateKey}), computer: id => id === computerId ? node : undefined, resolve: target => target === computerId || target === node.alias ? node : undefined,
    computers: () => [node], principal: id => ({ id, role: 'agent', scope: 'control', targets: ['*'] }) };
  const router = createHubRouter(store, id => id === computerId && {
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
  for (const row of toolPayload(index).quick_start)
    assert(list.tools.find(tool => tool.name === row.tool).inputSchema.properties.action.enum.includes(row.action));
  const target = await describe(client, { action: 'list_app_capabilities' }, computerId);
  assert.equal(target.isError, false);
  assert.deepEqual(target._meta[DISCOVERY_META], topMetadata);
  const targetCatalog = toolPayload(target).catalog;
  assert.equal(targetCatalog.api_version, topMetadata.api_version);
  assert.notEqual(targetCatalog.action_catalog_sha256, topMetadata.action_catalog_sha256);
});

test('Hub-wide and targeted discovery use the actual callable surface and return structured success', async t => {
  const computerId = 'a'.repeat(16);
  const hubKeys=hubKeyPair();
  const node = { id: computerId, public: hubKeyPair().publicKey, alias: 'fixture', inbound: 'control', tags: [] };
  const store = { key:()=>({public:hubKeys.publicKey,private:hubKeys.privateKey}), computer: id => id === computerId ? node : undefined, resolve: target => target === computerId || target === node.alias ? node : undefined,
    computers: () => [node], principal: id => ({ id, role: 'agent', scope: 'control', targets: ['*'] }) };
  const router = createHubRouter(store, id => id === computerId && {
    capabilities: hubAdapterCapabilities, busy: () => false,
    request: (frame, { scope }) => dispatchHubFrame(frame, {
      access: { device: { id: 'fixture-target' }, client: 'fixture-hub', scope }, authorized: () => true,
    }),
  });
  const url = await startFixture(t, { definitions: hubToolDefinitions, dispatch: router.dispatch });
  const client = rpcClient(url);
  const init = await initialize(client, '2025-11-25');
  assert.match(init.instructions, /^This Hub can address multiple computers\./);
  assert.match(init.instructions, /target \(alias or computer_id\) beside action and params/);
  assert.match(init.instructions, /Omit target for Hub-wide discovery/);
  for (const tool of (await client('tools/list', {})).tools) {
    assert(Object.hasOwn(tool.inputSchema.properties, 'target'));
    assert(!Object.hasOwn(tool.inputSchema.properties, 'computer_id'));
  }
  {
    const params = {};
    const wide = toolPayload(await describe(client, params));
    assert.equal(wide.guidance, init.instructions);
    assert.match(wide.quick_start.find(row => row.action === 'list_nodes').goal, /Hub nodes/);
    assert.equal(wide.quick_start.some(row => row.action === 'list_devices'), false);
    const subscription = wide.quick_start.find(row => row.action === 'update_event_subscription');
    assert.equal(subscription.target, '<target from list_nodes>');
    assert.equal(Object.hasOwn(subscription.params, 'target'), false);
    const forwarded = toolPayload(await describe(client, params, computerId));
    assert.match(forwarded.guidance, /^This catalog describes the computer selected through the Hub\./);
    assert.match(forwarded.guidance, /target \(alias or computer_id\) beside action and params/);
    assert.doesNotMatch(forwarded.guidance, /Omit computer_id|direct Relay/);
    assert.match(forwarded.quick_start.find(row => row.action === 'list_devices').goal, /selected computer/);
  }
  const list = await client('tools/call', { name: 'rd_read', arguments: { action: 'list_nodes' } });
  assert.equal(Object.hasOwn(list, 'structuredContent'), false);
  assert.equal(toolPayload(list).nodes[0].computer_id, computerId);
  const wide = await describe(client, { action: 'read_file', detail: true });
  assert.match(toolPayload(wide).inputSchema.properties.path.description, /absolute path or path relative to the target paired root/);
  const targeted = await describe(client, {}, computerId);
  assert.equal(targeted.isError, false);
  assert(toolPayload(targeted).quick_start.some(row => row.action === 'run_command'));
  assert(!toolPayload(targeted).quick_start.some(row => /phone|pull_events/.test(row.action)));
  assert.deepEqual(toolPayload(targeted).catalog, catalogForTools(forwardedToolDefinitions));
  const readonly = await describe(rpcClient(url, read), {}, computerId);
  assert(toolPayload(readonly).quick_start.length > 0);
  assert(toolPayload(readonly).quick_start.every(row => row.tool === 'rd_read'));
  const unavailable = await describe(client, { action: 'pull_events' }, computerId);
  assert.equal(unavailable.isError, false);
  assert.equal(toolPayload(unavailable).error, 'unknown_action');
  const unknown = await client('tools/call', { name: 'rd_read', arguments: { action: 'list_nodes', target: 'no-such-node' } });
  assert.equal(unknown.isError, false);
  assert.equal(toolPayload(unknown).error, 'unknown_target');
  assert.deepEqual(toolPayload(unknown).next_call, { name: 'rd_read', arguments: { action: 'list_nodes' } });
  assert.deepEqual(toolPayload(unknown).candidates.map(row => row.computer_id), [computerId]);
  const mismatch = await client('tools/call', { name: 'rd_read', arguments: { target: computerId, action: 'run_command' } });
  assert.equal(toolPayload(mismatch).correct_tool, 'rd_control');
  const wrongPlacement = await describe(client, { computer_id: computerId }, computerId);
  assert.equal(toolPayload(wrongPlacement).error, 'invalid_args');
  assert.equal(toolPayload(wrongPlacement).field_scope, 'params');
});

test('MCP SDK receives a single JSON payload and separate image content', async t => {
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  const url = await startFixture(t, { dispatch(access, tool, args, options) {
    if (args.action === 'phone_screenshot') return toolResult({ screen: { seq: 4 } }, false, [image]);
    return dispatchCompact(access, tool, args, options);
  } });
  // Use real loopback HTTP while the offline regression guard disables global fetch.
  function localFetch(input, init = {}) {
    return new Promise((resolve, reject) => {
      const outgoing = request(input, { method: init.method, signal: init.signal,
        headers: Object.fromEntries(new Headers(init.headers)) }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null,
          { status: response.statusCode, headers: response.headers })));
      });
      outgoing.on('error', reject);
      outgoing.end(init.body);
    });
  }
  const client = new Client({ name: 'single-payload-sdk', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { fetch: localFetch, requestInit: {
      headers: { authorization: control },
    } }));
    const help = await client.callTool({ name: 'rd_read', arguments: { action: 'describe', params: { action: 'submit_task' } } });
    assert.equal(help.content.length, 1);
    assert.equal(Object.hasOwn(help, 'structuredContent'), false);
    assert.equal(toolPayload(help).examples[0].params.app, 'codex');
    const result = await client.callTool({ name: 'rd_read', arguments: { action: 'phone_screenshot' } });
    assert.equal(Object.hasOwn(result, 'structuredContent'), false);
    assert.deepEqual(toolPayload(result), { screen: { seq: 4 } });
    assert.deepEqual(result.content[1], image);
    const error = await client.callTool({ name: 'rd_read', arguments: { action: 'describe', params: { detail: 'bad' } } });
    assert.equal(error.isError, false);
    assert.equal(toolPayload(error).error, 'invalid_detail');
    assert.deepEqual(toolPayload(error).fields, ['detail']);
  } finally { await client.close(); }
});


test('Hub native Action Registry drives advertised actions, detailed descriptions and validation', () => {
  const advertised = new Map(hubToolDefinitions.map(tool => [tool.name, tool.inputSchema.properties.action.enum]));
  const catalog = catalogActionDescriptions(hubToolDefinitions);
  for (const entry of hubNativeActions) {
    const tool = entry.readOnlyHint ? 'ra_read' : 'ra_control';
    assert.equal(advertised.get(tool).filter(action => action === entry.action).length, 1);
    assert(!advertised.get(entry.readOnlyHint ? 'ra_control' : 'ra_read').includes(entry.action));
    const rows = catalog.filter(row => row.action === entry.action);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].inputSchema, entry.inputSchema);
    const description = toolPayload(describeActions({ action: entry.action, detail: true }, hubToolDefinitions, () => true));
    assert.deepEqual(description.inputSchema, entry.inputSchema);
    assert.equal(description.tool, tool);
    for (const { params } of entry.examples) assert.equal(hubNativeParameterFailure(entry.action, params), undefined);
    assert.equal(hubNativeParameterFailure(entry.action, { ...entry.examples[0].params, unrecognized_field: true }).error, 'invalid_args');
  }
  assert.equal(hubNativeParameterFailure('update_event_subscription', { op: 'ack', id: 'subscription', client_request_id: 'ack' }).error, 'invalid_args');
  assert.equal(hubNativeParameterFailure('hub_manage', { op: 'open_enrollment', client_request_id: 'open' }).error, 'invalid_args');
  assert.equal(hubNativeParameterFailure('list_nodes', { targets: Array(33).fill('node') }).error, 'invalid_args');
});


test('Hub transfer resolves the source alias before forwarding the canonical node contract', () => {
  const hub = catalogActionDescriptions(hubToolDefinitions).find(row => row.action === 'transfer_file');
  const node = catalogActionDescriptions(forwardedToolDefinitions).find(row => row.action === 'transfer_file');
  const { source_computer_id: hubSource, ...hubFields } = hub.inputSchema.properties;
  const { source_computer_id: nodeSource, ...nodeFields } = node.inputSchema.properties;
  assert.deepEqual(hubFields, nodeFields);
  assert.deepEqual(hub.inputSchema.required, node.inputSchema.required);
  assert.equal(hubSource.maxLength, 80);
  assert.equal(nodeSource.pattern, '^[a-f0-9]{16}$');
  assert(!hub.inputSchema.properties.from_target);
});
