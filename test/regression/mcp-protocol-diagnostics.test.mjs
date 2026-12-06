import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createHubRouter, hubToolDefinitions } from '../../server/hub/router.mjs';
import { compactDefinitions, dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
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

test('Relay HTTP initialize, tools/list and describe expose compatible discovery and build diagnostics', async t => {
  const url = await startFixture(t);
  const client = rpcClient(url);
  const readonly = rpcClient(url, read);
  const init = await initialize(client, '2025-11-25');
  assert.equal(init.protocolVersion, '2025-11-25');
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
  for (const tool of tools) {
    const actions = index.structuredContent.actions.filter(row => row.readOnlyHint === tool.annotations.readOnlyHint);
    assert.deepEqual(tool.inputSchema.properties.action.enum.filter(name => name !== 'describe'), actions.map(row => row.action));
  }
  const detail = await describe(readonly, { action: 'submit_task' });
  assert.equal(detail.isError, false);
  assert.equal(detail.structuredContent.action, 'submit_task');
  assert.equal(detail.structuredContent.readOnlyHint, false);
  assert.equal(detail.structuredContent.inputSchema.properties.session_policy.default, 'reuse');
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
