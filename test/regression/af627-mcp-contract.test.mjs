import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { addDevice } from '../../lib/auth.mjs';
import { publicResult, toolPayload, toolResult, wireToolName } from '../../lib/mcp-tool-result.mjs';
import { hostActions, linuxLiteActions } from '../../server/integrations/ra-mcp/schemas.mjs';
import { catalogActionDescriptions, describeActions, dispatchCompact, eventToolDefinitions, forwardedToolDefinitions,
  hostToolSurface, relayToolDefinitions } from '../../server/integrations/ra-mcp/compact.mjs';
import { dispatchHubFrame, hubAdapterCapabilities } from '../../server/integrations/ra-mcp/hub-adapter.mjs';
import { createHubRouter, hubToolDefinitions } from '../../server/hub/router.mjs';
import { hubKeyPair } from '../../server/hub/protocol.mjs';
import { fusionWorkerPeerTools } from '../../server/fusion/hub-worker-tools.mjs';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const { device } = addDevice('AF627 fixture');
const access = { device, scope: 'ra:read ra:control', client: 'af627' };
const authorized = () => true;
const id = '00000000-0000-4000-8000-000000000001';
const nodeId = '0123456789abcdef';
const alias = 'fixture-relay';
const cursor = '1.' + 'a'.repeat(64);
const validator = new AjvJsonSchemaValidator();
const validators = new WeakMap();

function satisfies(schema, value, context) {
  if (!validators.has(schema)) validators.set(schema, validator.getValidator(schema));
  const result = validators.get(schema)(value);
  assert.equal(result.valid, true, `${context}: ${JSON.stringify(value)} ${JSON.stringify(result.errorMessage)}`);
}

function fixture({ online = true, supported = hubAdapterCapabilities } = {}) {
  const seen = [];
  const keys = hubKeyPair();
  const node = { id: nodeId, public: hubKeyPair().publicKey, alias, inbound: 'control', tags: [] };
  const store = {
    key: () => ({ public: keys.publicKey, private: keys.privateKey }),
    computer: id => id === nodeId ? node : undefined,
    resolve: target => target === nodeId || target === alias ? node : undefined,
    computers: () => [node],
    principal: id => ({ id, role: 'owner', scope: 'control', targets: ['*'] }),
    indexSnapshotTasks: () => {},
    findOperation: () => null,
    taskTargets: task => task === id ? [{ computer_id: nodeId }] : [],
    routeReceipt: (_owner, _action, operation) => operation === id ? [{ computer_id: nodeId }] : [],
    controlState: { subscription: async () => undefined, subscriptions: async () => [] },
  };
  const peer = { busy: () => false, capabilities: supported, async request(frame, actor) {
    seen.push(frame);
    const taskPort = { handles: () => true, run(_access, action, args) {
      if (action === 'list_tasks') return args.cursor ? { tasks: [] } : { tasks: [], next_cursor: cursor };
      if (action === 'get_task') return { task_id: id, state: 'COMPLETED' };
      return { operation_id: id, operation: 'submit_task', state: 'SUCCEEDED' };
    } };
    const loadTools = async () => ({ runTool(_device, _scope, action, args) {
      if (action === 'list_app_capabilities') return { apps: {} };
      if (action === 'list_files') return { path: args.path, entries: [] };
      if (action === 'fusion_status') return { attention: [{ choices: [{ next_call: { name: 'ra_read',
        arguments: { action: 'get_task', params: { task_id: id } } } }] }] };
      assert.fail(`Unexpected fixture handler ${action}`);
    } });
    return dispatchHubFrame(frame, { access: { ...access, scope: actor.scope }, taskPort: frame.arguments?.action === 'fusion_status'
      || ['list_app_capabilities', 'list_files'].includes(frame.arguments?.action) ? undefined : taskPort,
    authorized, loadTools });
  } };
  const router = createHubRouter(store, id => online && id === nodeId ? peer : undefined);
  const call = (name, args, caller = access) => router.dispatch(caller, wireToolName(name), args, { authorized })
    .then(packet => toolPayload(publicResult(packet, args?.action === 'describe')));
  return { call, seen };
}

const worker = fusionWorkerPeerTools({
  grants: [{ computer_id: nodeId, access: 'write' }], access: 'write', deviceId: device.id, clientId: 'af627-worker',
  authorized, audit: () => {}, transport: {
    describe: () => ({ devices: [{ computer_id: nodeId, name: alias, peer_access: 'control' }] }),
    invokePeer: async (_device, input) => {
      if (input.action === 'list_nodes') return toolResult({ nodes: [{ computer_id: nodeId, alias, effective_access: 'control', online: true }] });
      assert.equal(input.computer_id, nodeId);
      if (input.action === 'list_files') return toolResult({ entries: [] });
      assert.fail(`Unexpected Worker action ${input.action}`);
    },
  },
});

const workerCall = (name, args) => worker.invoke({ tool: name, arguments: args }).then(toolPayload);

test('all advertised action schemas compile and all published recipes validate on their callable envelope', async t => {
  const surfaces = [
    ['relay', relayToolDefinitions(false, true)], ['relay-no-phone', relayToolDefinitions(false, false)],
    ['relay-events', eventToolDefinitions], ['relay-events-no-phone', relayToolDefinitions(true, false)],
    ['lite', hostToolSurface(linuxLiteActions)], ['lite-forwarded', hostToolSurface(hostActions, true), hubToolDefinitions],
    ['hub', hubToolDefinitions], ['forwarded', forwardedToolDefinitions, hubToolDefinitions], ['worker', worker.tools],
  ];
  for (const [name, definitions, envelope = definitions] of surfaces) {
    const snapshots = catalogActionDescriptions(definitions);
    const catalog = snapshots.find(row => row.action === 'describe');
    const declared = new Map(definitions.flatMap(tool => tool.inputSchema.properties.action.enum.map(action => [action, tool])));
    assert.equal(declared.size, definitions.flatMap(tool => tool.inputSchema.properties.action.enum).length, name);
    assert.deepEqual(new Set(snapshots.map(row => row.action)), new Set(declared.keys()), name);
    const byAction = new Map(snapshots.map(row => [row.action, row]));
    const visible = await (name === 'worker' ? workerCall('rd_read', { action: 'describe' })
      : Promise.resolve(toolPayload(describeActions({}, definitions, () => true))));
    let recipes = 0, requiredOmissions = 0;
    const verify = (action, toolName, { params, target }) => {
      const context = `${name}/${action}`;
      const tool = envelope.find(tool => wireToolName(tool.name) === wireToolName(toolName));
      const args = { action, ...(params !== undefined && { params }), ...(target !== undefined && { target }) };
      satisfies(tool.inputSchema, args, context);
      satisfies(byAction.get(action).inputSchema, params ?? {}, context);
      recipes++;
    };
    for (const [action, tool] of declared) {
      const entry = byAction.get(action);
      const params = { action, detail: true };
      const description = name === 'worker' ? await workerCall('rd_read', { action: 'describe', params })
        : toolPayload(describeActions(params, definitions, () => true));
      assert.equal(description.error, undefined, `${name}/${action}`);
      assert.deepEqual(description.inputSchema, entry.inputSchema);
      assert.equal(wireToolName(description.tool), wireToolName(tool.name));
      validator.getValidator(entry.inputSchema);
      for (const example of description.examples ?? []) {
        verify(action, tool.name, example);
        for (const field of description.required) {
          const request = { ...example.params };
          delete request[field];
          assert.equal(validator.getValidator(entry.inputSchema)(request).valid, false, `${name}/${action} missing ${field}`);
          requiredOmissions++;
        }
      }
      if (description.next_call) verify(description.next_call.arguments.action, description.next_call.name, description.next_call.arguments);
    }
    for (const recipe of visible.quick_start) verify(recipe.action, recipe.tool, recipe);
    for (const recipe of catalog.quick_start) verify(recipe.action, recipe.tool, recipe);
    t.diagnostic(`${name} actions=${declared.size} recipes=${recipes} required_omissions=${requiredOmissions}`);
  }
});

test('Hub global and targeted descriptions, discovery, paging and nested follow-ups use the public route', async () => {
  const { call, seen } = fixture();
  const follow = async (body, expected, args) => {
    assert(body.next_call, JSON.stringify(body));
    const { name, arguments: request } = body.next_call;
    assert.equal(request.action, expected);
    if (args) assert.deepEqual(request, args);
    const tool = hubToolDefinitions.find(tool => tool.name === wireToolName(name));
    satisfies(tool.inputSchema, request, expected);
    const detail = await call('rd_read', { action: 'describe', params: { action: expected, detail: true },
      ...(request.target && { target: request.target }) });
    satisfies(detail.inputSchema, request.params ?? {}, expected);
    const reply = await call(name, request);
    assert.equal(reply.error, undefined, JSON.stringify(reply));
    return reply;
  };
  const wide = await call('rd_read', { action: 'describe' });
  assert(wide.hub_wide_actions.includes('list_event_subscriptions'));
  const devices = await call('rd_read', { action: 'list_devices' });
  assert.equal(devices.nodes[0].computer_id, nodeId);
  const misplaced = await call('rd_control', { action:'register_agent', target:alias,
    params:{ session_key:'b'.repeat(64), client_request_id:'wrong-route' } });
  assert.match(misplaced.hint, /Omit target/);
  assert(!JSON.stringify(misplaced).includes('b'.repeat(64)));
  const missingApp = await call('rd_read', { action:'list_app_capabilities', target:alias, params:{ include_models:true } });
  assert.deepEqual(missingApp.missing_fields, ['app']);
  await follow(missingApp, 'list_app_capabilities');
  const selected = await call('rd_read', { action: 'describe', target: alias, params: { action: 'list_files', detail: true } });
  assert.equal(selected.error, undefined);
  const { target, params } = selected.examples[0];
  assert.equal(target, nodeId);
  assert.deepEqual((await call(selected.tool, { action: selected.action, target, params })).entries, []);
  const guide = await call('rd_read', { action: 'describe', target: alias });
  assert(guide.quick_start.every(recipe => recipe.target === nodeId));
  const unsupported = await call('rd_read', { action: 'describe', target: alias, params: { action: 'pull_events' } });
  assert.equal(unsupported.error, 'unknown_action');
  const missing = await call('rd_read', { action: 'list_files' });
  assert.equal(missing.error, 'target_required');
  assert.equal((await follow(missing, 'list_nodes')).nodes[0].computer_id, nodeId);
  const page = await call('rd_read', { action: 'list_tasks', params: { app: 'codex' } });
  await follow(page.nodes[0], 'list_tasks', { action: 'list_tasks', target: nodeId, params: { app: 'codex', limit: 5, cursor } });
  const fusion = await call('rd_read', { action: 'fusion_status', target: alias });
  await follow(fusion.attention[0].choices[0], 'get_task', { action: 'get_task', target: nodeId, params: { task_id: id } });
  assert.equal((await call('rd_read', { action: 'get_task', params: { task_id: id } })).state, 'COMPLETED');
  assert.equal((await call('rd_read', { action: 'operation_status', params: { operation_id: id } })).state, 'SUCCEEDED');
  const expired = await call('rd_read', { action: 'pull_events', params: { id: 'fixture-expired' } });
  assert.deepEqual((await follow(expired, 'list_event_subscriptions')).subscriptions, []);
  const offline = fixture({ online: false }).call;
  const unavailable = await offline('rd_read', { action: 'list_files', target: alias, params: { path: '.' } });
  assert.equal(unavailable.error, 'target_offline');
  const nodeStatus = await offline(unavailable.next_call.name, unavailable.next_call.arguments);
  assert.equal(nodeStatus.nodes[0].online, false);
  assert(seen.some(frame => frame.arguments?.params?.cursor === cursor));
  assert(!seen.some(frame => Object.hasOwn(frame.arguments ?? {}, 'target')));
});

test('missing fields, alternative selectors and correction calls remain actionable', async () => {
  const { call } = fixture();
  const follow = ({ next_call }) => call(next_call.name, next_call.arguments);
  const missingAction = await call('rd_read', {});
  assert.deepEqual(missingAction.missing_fields, ['action']);
  assert.equal(missingAction.field_scope, 'arguments');
  assert((await follow(missingAction)).quick_start.length);
  const missingId = await call('rd_control', { action: 'update_event_subscription', params: { op: 'ack', client_request_id: 'ack' } });
  assert.deepEqual(missingId.missing_fields, ['id']);
  assert.deepEqual(missingId.one_of_fields, ['cursor', 'event_id']);
  assert.equal((await follow(missingId)).action, 'update_event_subscription');
  const invalid = await call('rd_control', { action: 'update_event_subscription', params: { op: 'unsubscribe', id: 'sub', replay: 'retained', client_request_id: 'unsub' } });
  assert.deepEqual(invalid.fields, ['replay']);
  const enrollment = await call('rd_control', { action: 'hub_manage', params: { op: 'open_enrollment', client_request_id: 'open' } });
  assert.deepEqual(enrollment.missing_fields, ['kind']);
  const wrongTool = await call('rd_read', { action: 'run_command', target: alias });
  assert.equal(wrongTool.correct_tool, 'rd_control');
  assert.equal((await follow(wrongTool)).action, 'run_command');
  const readOnly = { ...access, scope: 'ra:read' };
  const denied = await call('rd_control', { action: 'update_event_subscription', params: {} }, readOnly);
  assert.equal(denied.error, 'scope_required');
  assert.equal(denied.next_call, undefined);
  const receipt = await call('rd_read', { action: 'operation_status', params: {} });
  assert.deepEqual(receipt.required_alternatives, [['operation_id'], ['action', 'client_request_id'], ['receipt_ticket']]);
  assert.equal((await follow(receipt)).action, 'operation_status');
  const local = (name, args) => dispatchCompact(access, name, args, { loadTools: async () => ({}) }).then(toolPayload);
  const missingParams = await local('ra_control', { action: 'submit_task' });
  assert.equal(missingParams.field_scope, 'arguments');
  assert.equal((await local(missingParams.next_call.name, missingParams.next_call.arguments)).action, 'submit_task');
  const view = await local('ra_read', { action: 'read_session', params: { app: 'codex', thread_id: 'fixture', project_path: homedir(), view: 'settings' } });
  assert.deepEqual(view.missing_fields, ['kind']);
  const nodes = await local('ra_read', { action: 'list_nodes', params: { targets: ['unpaired-fixture'] } });
  assert.deepEqual(nodes.nodes, []);
  assert.deepEqual((await workerCall('rd_read', { action: 'list_files', target: nodeId, params: { path: '/fixture' } })).entries, []);
});

test('a native question advertises the required human input and the completed call passes the public schema', async () => {
  let answered;
  const taskPort = { handles: () => true, run(_caller, action, args) {
    if (action === 'get_task') return { task_id: id, state: 'WAITING', pending: { id: 'fixture-question', kind: 'question' } };
    assert.equal(action, 'approve_task');
    answered = args.answers_json;
    return { id, name: action, state: 'SUCCEEDED' };
  } };
  const call = (name, args) => dispatchCompact(access, name, args, { taskPort }).then(toolPayload);
  const { next_call } = await call('ra_read', { action: 'get_task', params: { task_id: id } });
  assert.deepEqual(next_call.required_fields, ['answers_json']);
  const describe = await call('ra_read', { action: 'describe', params: { action: 'approve_task', detail: true } });
  assert.equal(validator.getValidator(describe.inputSchema)(next_call.arguments.params).valid, false);
  const params = { ...next_call.arguments.params, answers_json: '[["fixture answer"]]' };
  satisfies(describe.inputSchema, params, 'approve_task question');
  const result = await call(next_call.name, { ...next_call.arguments, params });
  assert.equal(result.state, 'SUCCEEDED');
  assert.equal(answered, params.answers_json);
});

test('Hub rejects read-only desktop capture before forwarding', async () => {
  const {call,seen} = fixture();
  const result = await call('rd_read', {action:'computer_observe',target:alias,params:{}},
    {...access,scope:'ra:read'});
  assert.ok(result.error,JSON.stringify(result));
  assert.equal(seen.length,0);
});
