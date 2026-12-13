// Hub-native actions are the authoritative public contracts for this topology.
// Forwarded node actions continue to use the Core/MCP registry in schemas.mjs.
import { mailboxContracts } from './agent-mailbox.mjs';
import { channelNoticeContracts } from './channel-notices.mjs';

const str = { type: 'string', minLength: 1 };
const boundedText = maxLength => ({ ...str, maxLength });
const bool = { type: 'boolean' };
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const choice = (...values) => ({ type: 'string', enum: values });
const list = (items, maxItems) => ({ type: 'array', items, maxItems });
const requestId = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,160}$' };
const cursorField = { anyOf: [integer(0, Number.MAX_SAFE_INTEGER), { type: 'string', pattern: '^[0-9]{1,16}$' }] };
const nativeContract = (description, properties, required, examples, conditions = {}) => ({
  description, inputSchema: { type: 'object', additionalProperties: false, properties, required, ...conditions }, examples,
});
const contracts = {
  ...mailboxContracts,
  ...channelNoticeContracts,
  list_nodes: nativeContract('Discover accessible Hub nodes and currently connected build fingerprints. Use target or params.targets for detail. Source hashes compare exact server snapshots; compare release_commit when advertised by packed releases.',
    { targets: list(boundedText(80), 32), app: boundedText(40), capability: choice('scoped_execution', 'core_task'),
      tag: boundedText(80), online: bool, detail: bool, effective_access: choice('control','read','none'), fresh: bool }, [],
    [{ goal: 'Find online authorized nodes', params: { online: true } }]),
  hub_manage: nativeContract('Open an authorization enrollment window, edit node metadata, or request a policy update.',
    { op: choice('open_enrollment','set_node','request_policy'), kind: choice('node','agent','owner'), preset: { type:'object' },
      subject: str, client_request_id: requestId, target: str, alias: str, tags: list(str,128), inbound: choice('off','read','control'), can_control_peers: bool, peer_targets: list(str,128) },
    ['op','client_request_id'], [{ goal: 'Open a node enrollment window', params: { op:'open_enrollment', kind:'node', client_request_id:'enrollment-1', preset:{ alias:'worker', inbound:'read' } } }],
    { allOf: [{ if:{properties:{op:{const:'open_enrollment'}}}, then:{required:['kind']} }] }),
  list_event_subscriptions: nativeContract('List your current Hub event subscriptions.', {}, [], [{ goal:'Recover subscriptions',params:{} }]),
  pull_events: nativeContract('Read retained authorized events without acknowledging them.', { id: str, cursor: cursorField, wait_ms: integer(0,30000) }, ['id'],
    [{ goal:'Wait for matching events',params:{id:'<subscription ID>',wait_ms:1000} }]),
  update_event_subscription: nativeContract('Subscribe, acknowledge, or unsubscribe. Put the optional node selector in top-level target when subscribing. ACK and unsubscribe only need the subscription ID and their own parameters.',
    { op: choice('subscribe','ack','unsubscribe'), id: str, task_id: boundedText(256), task_ids: list(boundedText(256),128),
      replay: { ...choice('from_now','retained'), default:'from_now' }, cursor: cursorField, event_id: str, client_request_id: requestId },
    ['op','client_request_id'], [{ goal:'Subscribe to new events on one node',target:'<target from list_nodes>',params:{op:'subscribe',client_request_id:'sub-1'} },
      { goal:'Acknowledge a returned event',params:{op:'ack',id:'<subscription ID>',event_id:'<event_id>',client_request_id:'ack-1'} }],
    { allOf: [
      { if:{properties:{op:{const:'unsubscribe'}}}, then:{required:['id']} },
      { if:{properties:{op:{const:'ack'}}}, then:{required:['id'],anyOf:[{required:['cursor']},{required:['event_id']}]} },
    ] }),
};

export const hubNativeActions = Object.freeze(Object.entries(contracts).map(([action, contract]) => ({
  action, ...contract, readOnlyHint: !contract.inputSchema.properties.client_request_id,
  execution: 'hub',
})));
const byAction = new Map(hubNativeActions.map(entry => [entry.action, entry]));
export const hubNativeAction = action => byAction.get(action);
export const workerTargetSchema = { ...boundedText(80), description: 'Target alias or computer ID from list_nodes.' };
const readCapabilities = actions => Object.fromEntries(Object.entries(actions)
  .filter(([name]) => /^(read|list)[A-Z_]/.test(name)));
export function readOnlyAppView({ scoped_execution, can_create_session, dispatchable, dispatch, actions, effective_actions,
  static_capabilities, compatibility, transport_status, task_submission_modes, approval_modes,
  sendable_session_count, sessions, ...app }) {
  return { ...app, execution_access: 'read', can_create_task: false,
    ...(can_create_session !== undefined && { can_create_session: false }),
    ...(dispatchable !== undefined && { dispatchable: false }),
    ...(dispatch && { dispatch: { ...dispatch, dispatchable: false } }),
    ...(actions && { actions: readCapabilities(actions) }),
    ...(effective_actions && { effective_actions: readCapabilities(effective_actions) }),
    ...(static_capabilities && { static_capabilities: readCapabilities(static_capabilities) }),
    ...(sendable_session_count !== undefined && { sendable_session_count: 0 }),
    ...(sessions && { sessions: sessions.map(session => ({ ...session, sendable: false })) }) };
}
export function readOnlyNodeView(node, reason = node.blocked_reason) {
  const { applications, agents, supported_actions, ...row } = node;
  return { ...row, effective_access: 'read', blocked_reason: reason,
    ...(applications && { applications: applications.map(readOnlyAppView) }), ...(agents && { agents: agents.map(readOnlyAppView) }),
    ...(supported_actions && { supported_actions: { ...supported_actions, ra_control: [], canonical_write: false } }) };
}
export function filterNodeViews(nodes, params) {
  return nodes.filter(row => (params.online === undefined || row.online === params.online)
    && (!params.tag || row.tags?.includes(params.tag))
    && (!params.app || row.ready_apps?.includes(params.app))
    && (!params.capability || row.applications?.some(app => (!params.app || app.app === params.app)
      && row.effective_access === 'control'
      && (params.capability === 'scoped_execution' ? app.scoped_execution === true : app.can_create_task === true)))
    && (!params.effective_access || row.effective_access === params.effective_access));
}
export const workerNativeActions = Object.freeze(hubNativeActions.filter(entry => entry.action === 'list_nodes').map(entry => ({
  ...entry, description: 'Discover computers authorized for this Fusion work.',
  inputSchema: { ...entry.inputSchema, properties: Object.fromEntries(Object.entries(entry.inputSchema.properties)
    .filter(([key]) => ['targets', 'app', 'capability', 'detail', 'online', 'effective_access'].includes(key))) },
})));
const workerByAction = new Map(workerNativeActions.map(entry => [entry.action, entry]));
export const hubNativeReads = hubNativeActions.filter(entry => entry.readOnlyHint).map(entry => entry.action);
export const hubNativeWrites = hubNativeActions.filter(entry => !entry.readOnlyHint && entry.execution === 'hub').map(entry => entry.action);

// Validate the JSON Schema subset used by the Hub contracts. Conditions and
// shape errors are rejected before any management mutation or node dispatch.
function matches(schema, value) {
  if (schema.anyOf && !schema.anyOf.some(rule => matches(rule, value))) return false;
  if (schema.allOf && !schema.allOf.every(rule => matches(rule, value))) return false;
  if (schema.if && matches(schema.if, value) && schema.then && !matches(schema.then, value)) return false;
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'string' && (typeof value !== 'string' || value.includes('\0') ||
      value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity) ||
      schema.pattern && !new RegExp(schema.pattern).test(value))) return false;
  if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
  if (schema.type === 'integer' && (!Number.isSafeInteger(value) ||
      value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) return false;
  if (schema.type === 'array' && (!Array.isArray(value) || value.length > (schema.maxItems ?? Infinity) ||
      schema.items && !value.every(item => matches(schema.items, item)))) return false;
  if (schema.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) return false;
  if (schema.required && !schema.required.every(key => Object.hasOwn(value ?? {}, key))) return false;
  if (schema.properties) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (schema.additionalProperties === false && Object.keys(value).some(key => !Object.hasOwn(schema.properties, key))) return false;
    if (!Object.entries(schema.properties).every(([key, rule]) => !Object.hasOwn(value, key) || matches(rule, value[key]))) return false;
  }
  return true;
}
export function hubNativeParameterFailure(action, params, surface = 'hub') {
  const entry = surface === 'worker' ? workerByAction.get(action) : hubNativeAction(action);
  if (!entry || matches(entry.inputSchema, params)) return;
  const { properties, required } = entry.inputSchema;
  const fields = [...new Set([
    ...Object.keys(params ?? {}).filter(key => !Object.hasOwn(properties, key) || !matches(properties[key], params[key])),
    ...required.filter(key => !Object.hasOwn(params ?? {}, key)),
  ])];
  return { error: 'invalid_args', ...(fields.length && { fields }), field_scope: 'params' };
}
