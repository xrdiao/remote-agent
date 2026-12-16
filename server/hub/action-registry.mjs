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
const scheduleId = {type:'string',pattern:'^[a-f0-9]{64}$'};
const jobId = {type:'string',pattern:'^[A-Za-z0-9_.-]{1,80}$'};
const relay = {type:'object',additionalProperties:false,required:['from','to','local','remote'],
  properties:{from:boundedText(80),to:boundedText(80),local:boundedText(1024),remote:boundedText(1024)}};
const job = {type:'object',additionalProperties:false,required:['id','target','action','params'],
  properties:{id:jobId,target:boundedText(80),action:choice('run_command','submit_task'),
    params:{type:'object',description:'Normal action parameters without request identifiers.'},
    after:list(jobId,128),relay,relay_timeout_ms:integer(1000,604800000)}};
const contracts = {
  submit_schedule:nativeContract('Run an ordered queue in the Hub after disconnect. Each job uses its own target and existing command or task contract. after requires successful earlier jobs. Optional relay bridges immutable request/response files until terminal.json. Resource limits apply at admission only.',
    {client_request_id:requestId,concurrency:integer(1,16),jobs:{...list(job,256),minItems:1},
      resources:{type:'object',additionalProperties:false,required:['target'],properties:{
        target:boundedText(80),max_cpu_pct:integer(1,100),min_available_mib:integer(1,100000000)}}},
    ['client_request_id','jobs'],[{goal:'Run independent commands with automatic backfill',params:{client_request_id:'batch-1',concurrency:2,
      jobs:[{id:'first',target:'worker',action:'run_command',params:{cwd:'.',command:'echo ready'}}]}}]),
  schedule_status:nativeContract('List your recent schedules or inspect one. detail includes job and receipt IDs, queue and relay timings. wait_ms waits for change.',
    {schedule_id:scheduleId,detail:bool,wait_ms:integer(0,25000)},[],[{goal:'Recover schedules',params:{}}]),
  manage_schedule:nativeContract('Pause admission, resume, adjust concurrency or stop queued jobs. Already admitted jobs continue to settle.',
    {schedule_id:scheduleId,client_request_id:requestId,op:choice('pause','resume','stop','resize'),concurrency:integer(1,16)},
    ['schedule_id','client_request_id','op'],[{goal:'Pause new admissions',params:{schedule_id:'a'.repeat(64),client_request_id:'pause-1',op:'pause'}}],
    {allOf:[{if:{properties:{op:{const:'resize'}}},then:{required:['concurrency']}}]}),
  ...mailboxContracts,
  ...channelNoticeContracts,
  list_nodes: nativeContract('Discover nodes. dispatchable=true keeps only authorized apps with confirmed free slots. applications.available is usable now (null if unknown). verified_only=true requires recent successful inference and free slots. model requires a successful exact native model ID. Empty strict results include excluded counts by reason. CPU, memory, disk and GPU are snapshots. view=resources keeps only health, access and hardware. supports_list_tasks reflects Relay actions. Use target, targets or detail for builds, hardware, physical_slots and authorized_limit. fresh=true needs target or targets.',
    { view: choice('resources'), targets: list(boundedText(80), 32), app: boundedText(40), capability: choice('scoped_execution', 'core_task'),
      tag: boundedText(80), online: bool, dispatchable: bool, verified_only: bool, model: boundedText(180), detail: bool, effective_access: choice('control','read','none'), fresh: bool }, [],
    [{ goal: 'Inspect cluster hardware without live probes', params:{view:'resources'} },
      { goal: 'Find authorized executors with free slots', params: { dispatchable: true } },
      { goal: 'Find free executors with a successful native result in the last 30 minutes', params: { verified_only: true } }]),
  hub_manage: nativeContract('Open an authorization enrollment window, edit node metadata, or request a policy update. For set_node and request_policy supply the node as top-level target or params.target.',
    { op: choice('open_enrollment','set_node','request_policy'), kind: choice('node','agent','owner'), preset: { type:'object' },
      subject: str, client_request_id: requestId, target: str, alias: str, tags: list(str,128), inbound: choice('off','read','control'), can_control_peers: bool, peer_targets: list(str,128) },
    ['op','client_request_id'], [{ goal: 'Open a node enrollment window', params: { op:'open_enrollment', kind:'node', client_request_id:'enrollment-1', preset:{ alias:'worker', inbound:'read' } } }],
    { allOf: [{ if:{required:['op'],properties:{op:{const:'open_enrollment'}}}, then:{required:['kind']} }] }),
  list_event_subscriptions: nativeContract('List your current Hub event subscriptions.', {}, [], [{ goal:'Recover subscriptions',params:{} }]),
  pull_events: nativeContract('Read retained authorized events without acknowledging them.', { id: str, cursor: cursorField, wait_ms: integer(0,30000) }, ['id'],
    [{ goal:'Wait for matching events',params:{id:'<subscription ID>',wait_ms:1000} }]),
  update_event_subscription: nativeContract('Subscribe, acknowledge, or unsubscribe. Use terminal_only with task_id for task completion, failure or cancellation. Add run_id for the matching Fusion main terminal. Put the optional node selector in top-level target when subscribing. ACK and unsubscribe only need the subscription ID and their own parameters.',
    { op: choice('subscribe','ack','unsubscribe'), id: str, task_id: boundedText(256), task_ids: list(boundedText(256),128),
      terminal_only: bool, run_id: boundedText(256), replay: { ...choice('from_now','retained'), default:'from_now' }, cursor: cursorField, event_id: str, client_request_id: requestId },
    ['op','client_request_id'], [{ goal:'Subscribe to new events on one node',target:'<target from list_nodes>',params:{op:'subscribe',client_request_id:'sub-1'} },
      { goal:'Acknowledge a returned event',params:{op:'ack',id:'<subscription ID>',event_id:'<event_id>',client_request_id:'ack-1'} }],
    { allOf: [
      { if:{required:['terminal_only']}, then:{properties:{op:{const:'subscribe'}},required:['task_id'],not:{required:['task_ids']}} },
      { if:{required:['run_id']}, then:{required:['terminal_only'],properties:{terminal_only:{const:true}}} },
      { if:{required:['op'],properties:{op:{const:'subscribe'}}}, then:{not:{anyOf:['id','cursor','event_id'].map(key => ({required:[key]}))}} },
      { if:{required:['op'],properties:{op:{const:'unsubscribe'}}}, then:{required:['id'],not:{anyOf:['task_id','task_ids','replay','cursor','event_id'].map(key => ({required:[key]}))}} },
      { if:{required:['op'],properties:{op:{const:'ack'}}}, then:{required:['id'],anyOf:[{required:['cursor']},{required:['event_id']}],
        not:{anyOf:['task_id','task_ids','replay'].map(key => ({required:[key]}))}} },
    ] }),
};

export const hubNativeActions = Object.freeze(Object.entries(contracts).map(([action, contract]) => ({
  action, ...contract, readOnlyHint: !contract.inputSchema.properties.client_request_id,
  execution: 'hub',
})));
const byAction = new Map(hubNativeActions.map(entry => [entry.action, entry]));
export const hubNativeAction = action => byAction.get(action);
export const workerTargetSchema = { ...boundedText(80), description: 'Target alias or computer ID from list_nodes.' };
export const workerNativeActions = Object.freeze(hubNativeActions.filter(entry => entry.action === 'list_nodes').map(entry => ({
  ...entry, description: 'Discover computers authorized for this Fusion work. verified_only or model requires recent successful inference and free slots.',
  inputSchema: { ...entry.inputSchema, properties: Object.fromEntries(Object.entries(entry.inputSchema.properties)
    .filter(([key]) => ['view', 'targets', 'app', 'capability', 'dispatchable', 'verified_only', 'model', 'detail', 'online', 'effective_access'].includes(key))) },
})));
const workerByAction = new Map(workerNativeActions.map(entry => [entry.action, entry]));
export const hubNativeReads = hubNativeActions.filter(entry => entry.readOnlyHint).map(entry => entry.action);
export const hubNativeWrites = hubNativeActions.filter(entry => !entry.readOnlyHint && entry.execution === 'hub').map(entry => entry.action);

// Validate the JSON Schema subset used by the Hub contracts. Conditions and
// shape errors are rejected before any management mutation or node dispatch.
function matches(schema, value) {
  if (schema.anyOf && !schema.anyOf.some(rule => matches(rule, value))) return false;
  if (schema.allOf && !schema.allOf.every(rule => matches(rule, value))) return false;
  if (schema.not && matches(schema.not, value)) return false;
  if (schema.if && matches(schema.if, value) && schema.then && !matches(schema.then, value)) return false;
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'string' && (typeof value !== 'string' || value.includes('\0') ||
      value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity) ||
      schema.pattern && !new RegExp(schema.pattern).test(value))) return false;
  if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
  if (schema.type === 'integer' && (!Number.isSafeInteger(value) ||
      value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) return false;
  if (schema.type === 'array' && (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity) ||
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

function parameterFields(schema, params) {
  const missing = (schema.required ?? []).filter(key => !Object.hasOwn(params, key));
  const forbidden = (schema.not?.anyOf ?? []).filter(rule => matches(rule, params)).flatMap(rule => rule.required ?? []);
  const alternatives = schema.anyOf && !schema.anyOf.some(rule => matches(rule, params))
    ? schema.anyOf.flatMap(rule => parameterFields(rule, params).missing) : [];
  for (const rule of schema.allOf ?? []) {
    if (!rule.if || matches(rule.if, params)) {
      const nested = parameterFields(rule.then ?? rule, params);
      missing.push(...nested.missing);
      forbidden.push(...nested.forbidden);
      alternatives.push(...nested.alternatives);
    }
  }
  return { missing, forbidden, alternatives };
}

export function hubNativeParameterFailure(action, params, surface = 'hub') {
  const entry = surface === 'worker' ? workerByAction.get(action) : hubNativeAction(action);
  if (!entry || matches(entry.inputSchema, params)) return;
  const { properties } = entry.inputSchema;
  if (!params || typeof params !== 'object' || Array.isArray(params))
    return { error: 'invalid_args', fields: ['params'], field_scope: 'arguments' };
  const { missing, forbidden, alternatives } = parameterFields(entry.inputSchema, params);
  const missingFields = [...new Set(missing)];
  const fields = [...new Set([
    ...Object.keys(params).filter(key => !Object.hasOwn(properties, key) || !matches(properties[key], params[key])),
    ...missingFields, ...forbidden, ...alternatives,
  ])];
  return { error: 'invalid_args', fields, field_scope: 'params',
    ...(missingFields.length && { missing_fields: missingFields }),
    ...(alternatives.length && { one_of_fields: [...new Set(alternatives)] }) };
}
