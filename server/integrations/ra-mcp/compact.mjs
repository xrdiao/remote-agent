import { retiredAction, pendingCallback, orchestrationHint } from './action-guidance.mjs';
import { expandSessionId, projectSessionId, sessionIdSchema, supportsSessionId } from './session-id.mjs';
import { FUSION_STATUS_WAIT_MS } from '../../fusion/contract.mjs';
import { timing } from '../../task-timing.mjs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeTicketReference } from './receipt-tickets.mjs';
import { getValidDevice, operationFence, operationReceipt, readOwnedOperation, writeCurrentOperation } from '../../core/receipts.mjs';
import { getCurrentRequestKey, archiveRequestKey, requestConflict, requestFingerprint, requestKeyDigest, reserveRequestId } from '../../core/receipts.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { actionPolicy, definitions, definitionForAction, eventActions, checkArgs, acceptsClientRequestId, clientRequestIdSchema,
  declaredSessionAddress, detail, observationWait as wait, needsSessionWindow, routedWriteActions, phoneNames, publicSessionSchema, usesImplicitSessionAddress } from './schemas.mjs';
import { isWindowlessTask } from '../../agents/definitions.mjs';
import { publicErrorCode } from './errors.mjs';
import { phoneBlockReasons } from '../../phone/safety.mjs';
import { RA_MCP_GUIDANCE } from '../../fusion/contract.mjs';
import { actionCatalogMetadata, canonicalObject } from './protocol.mjs';
import { toolPayload, toolResult } from '../../../lib/mcp-tool-result.mjs';
import { canObserveReceipt, canObserveTask, conditionalResult, observationCall, presentReceipt, presentResult } from './result-view.mjs';
import { normalizeMcpPaths, withPeerWorkspace, workspaceAllowsSession, workspaceRoot } from './workspace.mjs';
import { localFilePath } from '../../../lib/platform.mjs';
import { hubLocalActor, hubUnknown, isDesktopAction } from '../../hub/protocol.mjs';
import { filterNodeViews, hubNativeActions, readOnlyAppView, workerNativeActions, workerTargetSchema } from '../../hub/action-registry.mjs';
import { computerId, computerName } from '../../../lib/auth.mjs';
import { observeNativeTaskChanges, subscribeTaskEvents } from '../../core/driver.mjs';

const publicDefinitions = definitions.filter(def => !actionPolicy(def.name).internal);
const publicActionDefinition = action => actionPolicy(action).internal ? undefined : definitionForAction(action);
const read = publicDefinitions.filter(def => def.annotations.readOnlyHint === true).map(def => def.name);
import { rememberFeedbackContext } from '../../core/mcp.mjs';

const control = publicDefinitions.filter(def => def.annotations.readOnlyHint === false).map(def => def.name);
if (read.length + control.length !== publicDefinitions.length || new Set([...read, ...control]).size !== publicDefinitions.length
    || publicActionDefinition('describe'))
  throw new Error('invalid_mcp_action_registry');

const policy = { type: 'string', enum: ['reuse', 'new'], default: 'reuse' };

const eventUpdate = 'update_event_subscription';
const eventOps = ['subscribe', 'unsubscribe', 'ack'];
const approvalAliases = new Map([['allow', 'once'], ['approve', 'once'], ['yes', 'once'], ['deny', 'reject'], ['no', 'reject']]);
const newRequestId = '<new stable request ID>';

function schemaFor(def) {
  const input = def.inputSchema, rules = actionPolicy(def.name);
  const properties = { ...input.properties };
  let required = [...input.required];
  if (acceptsClientRequestId(def)) {
    required = [...required.filter(key => key !== 'operation_id'), 'client_request_id'];
    delete properties.operation_id;
    properties.client_request_id = clientRequestIdSchema;
  }
  if (def.name === 'approve_task')
    properties.decision = { ...properties.decision, enum: [...properties.decision.enum, ...approvalAliases.keys()] };
  if (def.name === eventUpdate) {
    properties.op = properties.action;
    properties.action = { ...properties.action, deprecated: true, description: 'Legacy alias for op.' };
    return { ...input, properties, required: required.filter(key => key !== 'action'),
      oneOf: input.oneOf.map((rule, index) => ({ ...rule,
        properties: { op: { const: eventOps[index] }, action: { const: eventOps[index] } },
        allOf: [{ anyOf: [{ required: ['op'] }, { required: ['action'] }] }] })) };
  }
  if (rules.projection === 'session') delete properties.summary;
  if (rules.newTask) {
    delete properties.new_session;
    properties.session_policy = policy;
    properties.continue_task_id = input.properties.operation_id;
  }
  const submit = rules.continuation;
  if (submit) required = required.filter(key => key !== 'app' && key !== 'project_path');
  if (rules.longPoll) properties.wait_ms = wait;
  if (rules.receipt === 'task' || rules.receipt === 'process') properties.detail = detail;
  const schema = publicSessionSchema(def.name, { ...input, properties, required,
    ...(submit && { allOf: [{ anyOf: [{ required: ['app', 'project_path'] }, { required: ['continue_task_id'] }] }] }) });
  if (!supportsSessionId(def.name)) return schema;
  const address = ['app', 'thread_id', 'window_id', 'project_path', 'continue_task_id', 'transport'];
  const sessionOnly = { if: { required: ['session_id'] }, then: {
    not: { anyOf: [...address.map(key => ({ required: [key] })),
      { required: ['session_policy'], properties: { session_policy: { const: 'new' } } }] },
  } };
  const sessionRequired = { required: ['session_id'] };
  const withSession = { ...schema, properties: { ...schema.properties, session_id: sessionIdSchema } };
  if (submit) return { ...withSession, allOf: [{ anyOf: [...schema.allOf[0].anyOf, sessionRequired] }, sessionOnly] };
  return { ...withSession, required: schema.required.filter(key => !address.includes(key)), allOf: [sessionOnly],
    oneOf: [...schema.oneOf.map(branch => ({ ...branch,
      required: [...new Set([...schema.required, ...(branch.required ?? [])])],
    })), sessionRequired],
  };
}

const actionDescriptions = publicDefinitions.map(def => ({
  action: def.name, description: def.description, readOnlyHint: def.annotations.readOnlyHint, inputSchema: schemaFor(def),
}));
const describedByAction = new Map(actionDescriptions.map(description => [description.action, description]));

const hubComputerAddressing = 'Place computer_id beside action and params.';
const addressing = {
  relay: {
    guidance: 'This Relay addresses its local computer.',
    devicesGoal: 'Read this computer’s identity and file root',
  },
  hub: {
    guidance: 'This Hub can address multiple computers. Put target (alias or computer_id) beside action and params. Omit target for Hub-wide discovery and auto-routed session, task or receipt IDs.',
    devicesGoal: 'Find Hub computers. Call list_devices with a target for its file root',
  },
  worker: {
    guidance: 'Use list_nodes to discover task-authorized computers; put target (computer ID) beside action and params for node actions.',
    devicesGoal: 'Read the selected computer and file root',
  },
  forwarded: {
    guidance: 'This catalog describes the computer selected through the Hub. Keep the same target (alias or computer_id) beside action and params on subsequent calls.',
    devicesGoal: 'Read the selected computer’s identity and file root using its Hub target',
  },
};

const relayWideReads = new Set(['list_cluster_overview', 'list_nodes']);
const forwardableAction = action => isDesktopAction(action) && !actionPolicy(action).localControl
  && !eventActions.has(action) && !relayWideReads.has(action);

const signatures = {
  list_nodes: 'list_nodes(app?, online?, effective_access?) finds eligible computers.',
  list_app_capabilities: 'list_app_capabilities(app?, include_models?, settings_check?) checks readiness, slots and requested native settings.',
  list_files: 'list_files(path) lists files.', read_file: 'read_file(path) returns text and sha256.',
  list_tasks: 'list_tasks(app?, project_path?, project_match?, limit?, cursor?) finds tasks.',
  list_sessions: 'list_sessions(app?, workspace?, limit?, cursor?) finds reusable sessions.',
  read_session: 'read_session(session_id, view?, kind?) reads an exact session. kind is required for view=settings.',
  fusion_status: 'fusion_status(work_id, wait_ms?) reads work_status and work_phase. run_status describes the whole run. Supply target if unindexed.',
  get_task: 'get_task(task_id, if_version?, wait_ms?) reads a task and its next step.',
  operation_status: 'operation_status(operation_id or action+client_request_id, if_version?, wait_ms?) reads the original receipt.',
  send_message: 'send_message(session_id, message, when?) sends to an exact session.',
  run_command: 'run_command(cwd, command, timeout_ms?) runs a short command.',
  submit_task: 'submit_task(prompt, session_id or continue_task_id or app+project_path) reuses a matching session by default.',
  create_file: 'create_file(path, content) creates exclusively.',
  save_file: 'save_file(path, content, expected_sha256) replaces a checked version.',
  patch_file: 'patch_file(path, old_text, new_text, expected_sha256) edits a checked version.',
  transfer_file: 'transfer_file(source_computer_id, source_path, destination_path) copies to the selected receiver.',
  feedback: 'feedback(description) optionally reports real RA friction as encountered. RA links recent operations and the current build.',
};
const quickActions = ['list_nodes', 'list_app_capabilities', 'list_files', 'read_file', 'list_tasks', 'list_sessions',
  'get_task', 'operation_status', 'read_session', 'fusion_status', 'send_message', 'submit_task', 'run_command', 'create_file', 'save_file', 'patch_file', 'transfer_file', 'feedback'];


function toolDefinitions(topology, includeEvents = false, includePhones = topology === 'relay', hostActions) {
  return [true, false].map(readOnlyHint => {
    const actions = (readOnlyHint ? read : control).filter(action => (!hostActions || hostActions.has(action))
      && (topology === 'relay' || topology === 'hub' && relayWideReads.has(action) || forwardableAction(action))
      && (includeEvents || !eventActions.has(action)) && (includePhones || !phoneNames.has(action))
      && (topology === 'hub' || process.platform === 'linux' || !actionPolicy(action).transfer));
    const securitySchemes = [{ type: 'oauth2', scopes: [readOnlyHint ? 'ra:read' : 'ra:control'] }];
    const summary = [!readOnlyHint && 'Put a stable client_request_id in params for writes.',
      ...quickActions.filter(action => actions.includes(action)).map(action => signatures[action]),
      topology === 'hub' && actions.includes('feedback') && 'Omit target for feedback when one authorized maintainer is available.',
      readOnlyHint ? 'For in-progress work, follow next_call to wait for changes (up to 25000 ms). Use describe with params.action for other actions.'
        : 'Use ra_read describe with params.action for other actions. On UNKNOWN keep the original request ID.']
      .filter(Boolean).join(' ');
    return {
      name: readOnlyHint ? 'ra_read' : 'ra_control',
      description: addressing[topology].guidance + ' ' + summary,
      securitySchemes,
      _meta: { securitySchemes },
      annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { action: { type: 'string', enum: readOnlyHint ? [...actions, 'describe'] : actions }, params: { type: 'object' },
          ...(topology === 'hub' && { target: { ...workerTargetSchema } }) },
        required: readOnlyHint ? ['action'] : ['action', 'params'],
      },
    };
  });
}
export const compactDefinitions = toolDefinitions('relay');
export const eventToolDefinitions = toolDefinitions('relay', true);
export const hubToolDefinitions = toolDefinitions('hub');
export const forwardedToolDefinitions = toolDefinitions('forwarded');
const relayWithoutPhone = toolDefinitions('relay', false, false);
const relayEventsWithoutPhone = toolDefinitions('relay', true, false);
export const relayToolDefinitions = (events, phone) => phone
  ? events ? eventToolDefinitions : compactDefinitions
  : events ? relayEventsWithoutPhone : relayWithoutPhone;

export const hostToolSurface = (actions, forwarded = false) =>
  toolDefinitions(forwarded ? 'forwarded' : 'relay', false, false, actions);

const workerSurface = tools => tools[0]?.inputSchema.properties.target === workerTargetSchema;
function addressingForTools(tools) {
  if (workerSurface(tools)) return addressing.worker;
  if (tools[0]?.inputSchema.properties.target || tools === hubToolDefinitions) return addressing.hub;
  if (tools[0]?.description.startsWith(addressing.forwarded.guidance)) return addressing.forwarded;
  return addressing.relay;
}

function recipeTarget(entry, params, tools) {
  const surface = addressingForTools(tools);
  if (surface === addressing.relay || entry.execution === 'hub' || entry.action === 'describe') return {};
  if (surface === addressing.hub && (params.task_id || params.continue_task_id || params.session_id || entry.action === 'operation_status')) return {};
  return { target: '<target from list_nodes>' };
}

function examplesFor(entry, tools) {
  const examples = entry.examples ?? quickExamples[entry.action];
  return examples?.map(example => ({ ...example, ...recipeTarget(entry, example.params, tools) }));
}

export const mcpGuidance = tools => addressingForTools(tools).guidance + '\n' +
  (tools.some(tool => tool.inputSchema.properties.action.enum.includes('submit_task')) ? RA_MCP_GUIDANCE
    : 'Use list_devices for the paired root and describe for supported actions. Recover uncertain writes by the original request ID.')
  + (tools.some(tool => tool.inputSchema.properties.action.enum.includes('feedback'))
    ? '\nIf real RA friction comes up during your task, feedback is available in ra_control. Reporting is optional; continue your task.' : '');

const scopes = value => String(value || '').split(/\s+/);
export const hasControl = scope => scopes(scope).includes('ra:control');
export const hasRead = scope => hasControl(scope) || scopes(scope).includes('ra:read');
const obj = value => !!value && typeof value === 'object' && !Array.isArray(value);
const feedback = Symbol('compact validation feedback');
const fail = (code, fields, details) => { throw Object.assign(new Error(code), { fields, [feedback]: details }); };
const requestIdPattern = new RegExp(clientRequestIdSchema.pattern);
export const unexpectedFields = (value, allowed) => Object.keys(value).filter(key => !Object.hasOwn(allowed, key));
export const fieldFeedback = (fields, field_scope) => ({
  fields: fields.filter(field => /^[\w-]{1,80}$/.test(field)).slice(0, 20), field_scope, unknown_field_count: fields.length,
});

const quickCalls = [
  [null, 'list_devices'],
  ['Check native readiness, submission modes and available slots', 'list_app_capabilities'],
  ['Find matching lines', 'grep_files', { path: '.', pattern: '<search text>', max_matches: 20 }],
  ['Read inclusive lines. Repeat with if_sha256 to skip unchanged text', 'read_file', { path: 'README.md', start_line: 1, end_line: 40 }],
  ['Replace an exact text occurrence', 'patch_file', { path: '<file path>', old_text: '<existing text>',
    new_text: '<replacement text>', expected_sha256: '<SHA-256 from read_file>', client_request_id: '<new stable request ID>' }],
  ['Save a verified edit', 'save_file', { path: '<file path>', content: '<new text>',
    expected_sha256: '<sha256 from read_file>', client_request_id: '<stable write ID>' }],
  ['Copy bytes directly from an authorized peer to this Relay', 'transfer_file',
    { source_computer_id: '<source computer ID>', source_path: '<source path>',
      destination_path: '<target path>', client_request_id: '<stable transfer ID>' }],
  ['Run a short command at the paired root', 'run_command', { cwd: '.', command: 'git status --short', client_request_id: '<new stable request ID>' }],
  ['Acquire a short advisory lease', 'lease_file',
    { project_path: '<target project>', path: 'src/example.js', ttl_ms: 120000, client_request_id: '<stable lease request>' }],
  ['Release your original lease', 'release_file',
    { project_path: '<target project>', path: 'src/example.js', lease_id: '<lease_id>', client_request_id: '<stable release request>' }],
  ['Submit an authorized task. RA reuses a matching idle session by default', 'submit_task',
    { app: 'codex', project_path: '<project path>', prompt: '<goal and acceptance>', client_request_id: '<new stable request ID>' }],
  ['Read current ledger states and the same app’s scheduler slots', 'list_tasks',
    { app: 'codex', project_path: '<project path>' }],
  ['Discover Fusion workbenches and available controllers', 'fusion_status'],
  ['Submit a goal for Fusion to coordinate and verify', 'fusion_submit', {
    project_path: '<authorized project>', prompt: '<goal and completion conditions>', client_request_id: '<stable request ID>',
  }],
  ['Recover an existing event subscription', 'list_event_subscriptions'],
  ['Pull without acknowledging. Omit cursor to replay unhandled events', 'pull_events', { id: '<subscription id>' }],
  ['Subscribe by project or task. For ACK and unsubscribe see the action guide', 'update_event_subscription',
    { op: 'subscribe', task_id: '<task_id>', client_request_id: newRequestId }],
  ['Read task state and terminal output or pending native approval', 'get_task', { task_id: '<task_id>' }],
  ['Read bounded output. Repeat with if_version to skip unchanged text', 'read_task_output', { task_id: '<task_id>' }],
  ['Read a native session view. Settings takes kind. For older history, use next_before', 'read_session',
    { app: 'codex', project_path: '<project path>', thread_id: '<thread_id>', view: 'settings', kind: 'fast' }],
  ['Recover the original receipt and linked task ledger state', 'operation_status',
    { action: '<original control action>', client_request_id: '<original request ID>' }],
];

const quickExamples = {
  gate_create: [{goal:'Ask the coordinator for a decision', params:{task_id:'<task ID>',question:'Which test suite?',options:['fast','full'],client_request_id:newRequestId}},
    {goal:'Escalate to the paired operator',params:{work_id:'<work ID>',question:'Continue?',requires_human:true,client_request_id:newRequestId}}],
  gate_status: [{goal:'Check the decision',params:{gate_id:'<gate ID>'}}],
  gate_resolve: [{goal:'Choose the fast suite',params:{gate_id:'<gate ID>',answer:'fast',client_request_id:newRequestId}}],
  worker_result: [{ goal: 'Report completed work',
    params: { task_id: '<task ID>', dispatch_id: '<dispatch ID>', status: 'succeeded', client_request_id: newRequestId } }],
  task_abandon: [{ goal: 'Release an unresolved dispatch',
    params: { task_id: '<task ID>', dispatch_id: '<dispatch ID>', client_request_id: newRequestId } }],
  send_message: [{ goal: 'Send to a listed session',
    params: { session_id: '<session_id from list_sessions>', message: '<message>', client_request_id: newRequestId } }],
  read_session: [{ goal: 'Read a listed session',
    params: { session_id: '<session_id from list_sessions>', view: 'summary' } }],
  set_session_setting: [{ goal: 'Set a native session setting using the value from read_session(view=settings)',
    params: { app: 'codex', project_path: '<project path>', thread_id: '<thread_id>', kind: 'fast',
      value: '<native value>', client_request_id: '<new stable request ID>' } }],
  submit_task: [
    { goal: 'Submit work', params: { app: 'codex', project_path: '<project path>',
      prompt: '<goal and acceptance>', client_request_id: '<new stable request ID>' } },
    { goal: 'Start a tracked turn in a listed session', params: { session_id: '<session_id from list_sessions>',
      prompt: '<next goal>', client_request_id: newRequestId } },
    { goal: 'Continue an owned task', params: { continue_task_id: '<task ID>',
      prompt: '<next goal>', client_request_id: '<new stable request ID>' } },
  ],
  update_event_subscription: [
    { goal: 'Subscribe to one task', params: { op: 'subscribe', task_id: '<task_id>', replay: 'retained', client_request_id: newRequestId } },
    { goal: 'Confirm handling after verifying the result', params: { op: 'ack', id: '<subscription id>', event_id: '<event_id>',
      verification: { ack_ref: '<from pull_events>', evidence: '<what you checked or recorded>' }, client_request_id: newRequestId } },
  ],
  fusion_status: [
    { goal: 'Wait for a delivery or pending decision', params: { work_id: '<work ID>', wait_ms: FUSION_STATUS_WAIT_MS } },
  ],
  fusion_submit: [
    { goal: 'Submit a new goal', params: { project_path: '<authorized project>', prompt: '<goal>', client_request_id: '<stable request ID>' } },
    { goal: 'Iterate on the same work and main session', params: { run_id: '<run ID>', work_id: '<work ID>',
      prompt: '<revision>', client_request_id: '<new stable request ID>' } },
  ],

  approve_task: [
    { goal: 'Approve this permission request once after checking it',
      params: { task_id: '<task_id>', request_id: '<pending.id>', kind: 'permission', decision: 'once', client_request_id: newRequestId } },
    { goal: 'Answer the current native question using the user’s choices',
      params: { task_id: '<task_id>', request_id: '<pending.id>', kind: 'question',
        answers_json: '[["<answer to the first question>"]]', client_request_id: newRequestId } },
  ],
  mail_peek: [{ goal: 'Inspect your OAuth inbox', params: {} }],
  mail_wait: [{ goal: 'Wait for unread mail', params: { wait_ms: 25000 } }],
  mail_status: [{ goal: 'Recover the sent receipt', params: { write_action: 'mail_send', client_request_id: 'question-1' } }],
  mail_send: [{ goal: 'Ask a dispatched task a question', params: {
    to: 'task:<task_id>', kind: 'question', body: 'Did the build finish?', client_request_id: 'question-1' } }],
  mail_read: [{ goal: 'Consume your oldest unread message', params: { client_request_id: 'read-1' } }],
  mail_ack: [{ goal: 'Explicitly acknowledge a message', params: { message_id: '<message_id>', client_request_id: 'ack-1' } }],
  manage_session: [
    { goal: 'Rename a Codex backend session if advertised by read_session(view=actions)',
      params: { action: 'rename', app: 'codex', window_id: 'backend', thread_id: '<thread_id>',
        name: '<new title>', client_request_id: '<new stable request ID>' } },
  ],
};

export function isReceiptAction(action) {
  const definition = definitionForAction(action);
  return Boolean(definition && acceptsClientRequestId(definition));
}

function surfaceDescriptions(tools, allowed = () => true) {
  const names = new Set(tools.flatMap(tool => tool.inputSchema.properties.action.enum));
  const native = workerSurface(tools) ? workerNativeActions
    : tools[0]?.inputSchema.properties.target ? hubNativeActions : [];
  const entries = new Map(actionDescriptions.map(entry => [entry.action, entry]));
  for (const entry of native) entries.set(entry.action, entry);
  const surface = addressingForTools(tools);
  return [...entries.values()].filter(entry => names.has(entry.action) && allowed(entry.action)).map(entry => {
    if (entry.action === 'transfer_file' && surface === addressing.hub) return {
      ...entry,
      description: 'Copy a file to target. Both target and source_computer_id accept a Hub alias or computer ID. Direct Hub calls require caller read on the source and control on target. Fusion calls also require a valid work delegation. For replacement, expected_sha256 is the current destination SHA-256. Omit it for a new file. Follow next_call to verify the transferred source digest.',
      inputSchema: { ...entry.inputSchema, properties: { ...entry.inputSchema.properties,
        source_computer_id: { type: 'string', minLength: 1, maxLength: 80, description: 'Source Hub alias or computer ID.' },
      } },
    };
    if (entry.action === 'list_app_capabilities' && surface === addressing.hub) return {
      ...entry,
      description: entry.description + ' Omit target for per-node readiness and errors. Project, models, settings, sessions and detailed evidence require a target.',
    };
    if (entry.action !== 'operation_status' || surface === addressing.relay) return entry;
    const schema = entry.inputSchema;
    const directOnly = new Set(['issue_receipt_ticket', 'issue_cancel_ticket', 'prepare_write', 'task_id']);
    const properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !directOnly.has(key)));
    const oneOf = schema.oneOf.filter(rule => !rule.required?.some(key => directOnly.has(key))).map(rule => ({
      ...rule, ...(rule.not?.anyOf && { not: { ...rule.not, anyOf: rule.not.anyOf.filter(condition =>
        !condition.required?.some(key => directOnly.has(key))) } }),
    }));
    return { ...entry,
      description: 'Recover the original receipt by operation_id, or action and client_request_id. Use the original target when known; Hub can route indexed receipts automatically. A receipt_ticket issued on the direct destination also reads the original receipt. Ticket issuance is direct-only. For active receipts, follow next_call or pass if_version and wait_ms (up to 25000). Never resubmit an UNKNOWN write.',
      inputSchema: { ...schema, properties, oneOf },
    };
  });
}

function describeContract(actions, tools) {
  const names = new Set(actions.map(entry => entry.action));
  names.add('describe');
  const inputSchema = { type: 'object', additionalProperties: false, required: [], properties: {
    action: { type: 'string', enum: [...names] },
    detail: { type: 'boolean', description: 'Include the exact schema for the selected action.' },
  } };
  const entries = new Map(actions.map(entry => [entry.action, entry]));
  const quick_start = quickCalls.filter(([, action]) => names.has(action)).map(([goal, action, params]) => {
    const entry = entries.get(action);
    const example = entry.examples?.[0];
    params = example?.params ?? params;
    return { goal: example?.goal ?? goal ?? addressingForTools(tools).devicesGoal,
      tool: entry.readOnlyHint ? 'ra_read' : 'ra_control', action, ...(params && { params }),
      ...(example?.target ? { target: example.target } : recipeTarget(entry, params ?? {}, tools)) };
  });
  if (names.has('list_nodes')) quick_start.unshift({ goal: 'Discover accessible Hub nodes and their effective permissions', tool: 'ra_read', action: 'list_nodes' });
  return { action: 'describe', description: 'Read the action guide or describe one action.', readOnlyHint: true,
    inputSchema, guidance: mcpGuidance(tools), quick_start };
}

const overviewActions = new Set(['list_nodes', 'list_devices', 'list_app_capabilities', 'read_file',
  'run_command', 'submit_task', 'list_tasks', 'update_event_subscription', 'operation_status']);

function overviewRecipes(recipes, tools) {
  const surface = addressingForTools(tools);
  const usesHubDirectory = (surface === addressing.hub || surface === addressing.worker)
    && recipes.some(row => row.action === 'list_nodes');
  return recipes.filter(row => overviewActions.has(row.action) && !(usesHubDirectory && row.action === 'list_devices'));
}

export function catalogActionDescriptions(tools) {
  const actions = surfaceDescriptions(tools);
  const described = describeContract(actions, tools);
  const examples = Object.fromEntries(actions.flatMap(entry => {
    const examples = examplesFor(entry, tools);
    return examples ? [[entry.action, examples]] : [];
  }));
  return [...actions, { ...described, quick_start: overviewRecipes(described.quick_start, tools), examples }];
}

const catalogCache = new WeakMap();
export function catalogForTools(tools) {
  if (!catalogCache.has(tools)) catalogCache.set(tools, actionCatalogMetadata(catalogActionDescriptions(tools), tools));
  return catalogCache.get(tools);
}

const ruleKeys = ['type', 'enum', 'minimum', 'maximum', 'default', 'minLength', 'maxLength', 'pattern'];
function fieldRules(schema, fields, keys = ruleKeys) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(schema.properties, key)).flatMap(key => {
    const property = schema.properties[key];
    const rules = keys.filter(rule => Object.hasOwn(property, rule)).map(rule => [rule, property[rule]]);
    return rules.length ? [[key, Object.fromEntries(rules)]] : [];
  }));
}

export function describeActions(params, tools, allowed, extra = {}) {
  const actions = surfaceDescriptions(tools, allowed);
  const catalog = catalogForTools(tools);
  const { guidance, quick_start, ...describe } = describeContract(actions, tools);
  const { inputSchema } = describe;
  try {
    const retired = retiredAction(params?.action);
    if (retired && !actions.some(entry => entry.action === params.action)) return toolResult(retired);
    parameterError('describe', inputSchema, params);
    validateDetail(params);
    if (!Object.hasOwn(params, 'action')) {
      if (params.detail) fail('missing_required_argument', ['action']);
      return toolResult({ guidance, catalog, quick_start: overviewRecipes(quick_start, tools), ...extra });
    }
    const entry = params.action === 'describe' ? describe : actions.find(row => row.action === params.action);
    if (!entry) fail('unknown_action', ['action']);
    const schema = entry.inputSchema;
    const required = schema.required;
    const fields = Object.keys(schema.properties);
    const optional = fields.filter(field => !required.includes(field));
    const tool = entry.readOnlyHint ? 'ra_read' : 'ra_control';
    const summary = { action: entry.action, description: entry.description, required, optional, tool, catalog };
    const recipe = quick_start.find(row => row.action === entry.action);
    const examples = examplesFor(entry, tools) ?? (recipe ? [{ goal: recipe.goal, params: recipe.params ?? {},
      ...(recipe.target && { target: recipe.target }) }] : undefined);
    const hint = entry.action === 'submit_task'
      ? 'Use isolation=worktree or clone for a fresh session in a Git project. Recover by the original request ID.'
      : orchestrationHint(entry.action);
    if (hint && examples?.length) {
      const { target, params } = examples[0];
      summary.hint = hint;
      summary.next_call = { name: tool, arguments: { action: entry.action, ...(target && { target }), params } };
    }
    if (params.detail) return toolResult({ ...entry, ...summary, ...(examples && { examples }) });
    const { oneOf, anyOf, allOf } = schema;
    const summaryFields = entry.action === 'operation_status' ? fields.filter(field => field !== 'action') : fields;
    const conciseRules = ['enum', 'minimum', 'maximum', 'default'];
    const visibleFields = fieldRules(schema, summaryFields, conciseRules);
    if (entry.action === 'run_command') Object.assign(visibleFields, fieldRules(schema, ['command'], ['maxLength']));
    return toolResult({ ...summary, fields: visibleFields,
      ...((oneOf || anyOf || allOf) && { conditions: { oneOf, anyOf, allOf } }),
      ...(examples && { examples }) });
  } catch (error) {
    const code = publicErrorCode(error);
    return toolResult({ error: code, action: 'describe',
      ...parameterFeedback(error, code, 'describe', inputSchema, params) }, true);
  }
}
const active = task => canObserveTask(task) && task.state !== 'WAITING' && !task.waiting;
const readsInFlight = new Map();
const waitingByDevice = new Map();
let waiterCount = 0;

async function pollObservation(access, { taskId, ms, signal, authorized, read, fallback = read, shouldWait }) {
  const key = taskId && [access.device.id, access.client, taskId].join('\0');
  const count = waitingByDevice.get(access.device.id) || 0;
  if (count >= 4 || waiterCount >= 24) fail('task_poll_busy');
  waitingByDevice.set(access.device.id, count + 1);
  waiterCount++;
  const deadline = performance.now() + ms;
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const recheck = () => {
    if (signal?.aborted) fail('request_cancelled');
    if (!authorized()) fail('device_pairing_revoked');
  };
  let snapshot, wake = new AbortController();
  const notify = () => wake.abort();
  const detach = taskId ? [
    observeNativeTaskChanges((app, threadId) => {
      if (snapshot?.app === app && snapshot.thread_id === threadId) notify();
    }),
    subscribeTaskEvents({ publish: event => { if (event.taskId === taskId) notify(); } }),
  ] : [];
  try {
    while (true) {
      recheck();
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      let pending = key ? readsInFlight.get(key) : read();
      if (!pending) {
        if (readsInFlight.size >= 24 || [...readsInFlight.keys()].filter(value => value.startsWith(access.device.id + '\0')).length >= 4)
          fail('task_poll_busy');
        pending = read().finally(() => readsInFlight.delete(key));
        readsInFlight.set(key, pending);
      }
      // Periodic auth checks are independent of the native read duration.
      while (true) {
        const budget = Math.max(0, Math.min(timing('task_long_poll_auth'), deadline - performance.now()));
        const reply = await Promise.race([pending.then(task => ({ task })),
          delay(budget, null, { signal: stop })]);
        recheck();
        if (reply) { snapshot = reply.task; break; }
        if (deadline <= performance.now()) break;
      }
      if (snapshot && !shouldWait(snapshot)) return snapshot;
      if (deadline <= performance.now()) break;
      try {
        await delay(Math.max(0, Math.min(timing('task_long_poll_read'), deadline - performance.now())),
          null, { signal: AbortSignal.any([stop, wake.signal]) });
      } catch (error) { if (!wake.signal.aborted || stop.aborted) throw error; }
      wake = new AbortController();
    }
    recheck();
    const result = snapshot || await fallback();
    recheck();
    return { ...result, timed_out: true };
  } finally {
    for (const unsubscribe of detach) unsubscribe();
    controller.abort();
    waiterCount--;
    const remaining = waitingByDevice.get(access.device.id) - 1;
    if (remaining) waitingByDevice.set(access.device.id, remaining);
    else waitingByDevice.delete(access.device.id);
  }
}

// Receipt success confirms the submission. Feedback processing and delivery are separate.
function feedbackGuidance(view, access, options) {
  if (view.state !== 'SUCCEEDED' || !view.result || !hasControl(access.scope)) return view;
  const { feedback_id, batch_id, processing_state } = view.result;
  if (view.operation === 'feedback_batch' && batch_id && (processing_state === 'batch_already_active'
      || view.result.queue && ['awaiting_work', 'work_batch_read'].includes(processing_state))) {
    view.next_call = { name: 'ra_control', arguments: { action: 'feedback_batch', params: {
      op: 'read', batch_id, client_request_id: 'read-feedback:' + batch_id + ':' + view.operation_id,
    } } };
  }
  if (view.operation !== 'feedback' || !feedback_id || processing_state === 'resolved') return view;
  if (options.pairedAuthority && access.hub_event_owner) view.work_subscription = {
    event: 'feedback.resolved', params: { target: view.computer_id, task_id: feedback_id, replay: 'retained' },
    run_in_current_thread: true,
  };
  Object.assign(view, view.work_subscription ? pendingCallback
    : { callback_available: false, callback_reason: 'relay_pull_only' });
  if (view.operation_id) {
    view.next_call_kind = 'poll_receipt';
    view.next_call = observationCall('operation_status', { operation_id: view.operation_id }, wait.maximum, view.version);
    return view;
  }
  view.next_call_kind = 'pull_subscription';
  view.next_call = { name: 'ra_control', arguments: { action: 'update_event_subscription', params: {
    op: 'subscribe', task_id: feedback_id, replay: 'retained', client_request_id: 'subscribe-feedback:' + feedback_id,
    ...(!options.pairedAuthority && { name: 'feedback.resolved' }),
  } } };
  return view;
}

async function observeReceipt(access, params, signal, authorized, read, options) {
  const project = row => presentReceipt(safeReceipt(row), params.detail);
  const conditional = row => conditionalResult('operation_status', project(row), params);
  let version = params.if_version;
  const shouldWait = row => {
    if (!canObserveReceipt(row)) return false;
    const view = conditional(row);
    version ??= view.version;
    return version === view.version;
  };
  const row = params.wait_ms ? await pollObservation(access, {
    ms: params.wait_ms, signal, authorized, read, shouldWait,
  }) : await read();
  if (!authorized()) fail('device_pairing_revoked');
  const observing = canObserveReceipt(row);
  const view = observing || params.if_version !== undefined || params.wait_ms
    ? conditional(row) : project(row);
  if (observing && view.operation_id) {
    const reference = params.receipt_ticket ? { receipt_ticket: params.receipt_ticket } : { operation_id: view.operation_id };
    view.next_call = observationCall('operation_status', reference, wait.maximum, view.version, params.detail);
  }
  return feedbackGuidance(view, access, options);
}

async function lookupOperationId(access, action, clientRequestId) {
  if (typeof clientRequestId !== 'string' || !requestIdPattern.test(clientRequestId))
    fail('invalid_client_request_id');
  const target = requestKeyDigest(access, action, clientRequestId);
  try { return (await getCurrentRequestKey(target)).id; }
  catch (error) {
    if (error.code === 'ENOENT') fail('operation_not_found');
    throw error;
  }
}

async function settingRequestBinding(access, action, clientRequestId) {
  if (action !== 'set_session_setting') return undefined;
  try { return await getCurrentRequestKey(requestKeyDigest(access, action, clientRequestId)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function parameterError(action, input, params) {
  if (!obj(params)) fail('invalid_args', ['params'], { field_scope: 'arguments' });
  const unknown = unexpectedFields(params, input.properties);
  if (unknown.length) fail('invalid_args', undefined, fieldFeedback(unknown, 'params'));
  if (input.required.includes('client_request_id')) {
    if (!Object.hasOwn(params, 'client_request_id')) fail('client_request_id_required', ['client_request_id']);
    if (typeof params.client_request_id !== 'string' || !requestIdPattern.test(params.client_request_id))
      fail('invalid_client_request_id', ['client_request_id']);
  }
  if (action === eventUpdate) {
    if (!Object.hasOwn(params, 'op') && !Object.hasOwn(params, 'action')) fail('missing_required_argument', ['op']);
    if (params.op !== undefined && params.action !== undefined && params.op !== params.action) fail('invalid_op', ['op']);
    const op = params.op ?? params.action;
    if (!eventOps.includes(op)) fail('invalid_op', ['op']);
    if (op === 'subscribe' && params.project_path === undefined && params.task_id === undefined)
      fail('missing_required_argument', ['project_path', 'task_id']);
    const required = op === 'ack' ? ['id', 'event_id', 'verification'] : op === 'unsubscribe' ? ['id'] : [];
    const missing = required.filter(key => params[key] === undefined);
    if (missing.length) fail('missing_required_argument', missing);
  }
  const nativeRequired = supportsSessionId(action) && !Object.hasOwn(params, 'session_id')
    ? [...input.required, ...publicActionDefinition(action).inputSchema.required.filter(key => key === 'thread_id' || key === 'app' && action !== 'submit_task')]
    : undefined;
  const missing = (nativeRequired ?? input.required).filter(key => !Object.hasOwn(params, key));
  if (missing.length) fail('missing_required_argument', missing);
}

function validateDetail(params) {
  if (params.detail !== undefined && typeof params.detail !== 'boolean') fail('invalid_detail', ['detail']);
}

const sessionAddressErrors = new Set(['invalid_window_id', 'session_not_found_or_ambiguous',
  'session_not_found_or_remote', 'native_session_missing', 'native_window_project_ambiguous', 'binding_mismatch', 'task_project_mismatch']);

function sessionParameterFeedback(action, params, code, schema, bound = false) {
  if (!usesImplicitSessionAddress(action) || !obj(params)) return {};
  const usable = Object.fromEntries(Object.entries(params).filter(([key, value]) => {
    if (!Object.hasOwn(schema.properties, key)) return false;
    const field = schema.properties[key];
    if (field.type === 'integer') return Number.isInteger(value) && value >= field.minimum && value <= field.maximum;
    if (field.type === 'boolean') return typeof value === 'boolean';
    return typeof value === 'string' && value.length >= (field.minLength ?? 0) && value.length <= (field.maxLength ?? Infinity)
      && !value.includes('\0') && (!field.enum || field.enum.includes(value)) && (!field.pattern || new RegExp(field.pattern).test(value));
  }));
  const fixAddress = sessionAddressErrors.has(code);
  const next_call = fixAddress && usable.app ? { name: 'ra_read', arguments: { action: 'list_sessions',
    params: { app: usable.app, ...(usable.project_path && { workspace: usable.project_path }) } } } : undefined;
  const example = { ...usable };
  if (fixAddress) example.window_id = '<exact window_id from list_sessions>';
  if (bound) example.client_request_id = '<new stable request ID>';
  if (code === 'native_setting_not_available' && action === 'set_session_setting')
    example.value = '<native value from read_session>';
  if (action === 'read_session') {
    if (example.kind && !example.view) example.view = 'settings';
    if (example.view === 'settings') example.kind ??= 'model';
    else delete example.kind;
    if (example.view && example.view !== 'history') {
      delete example.before;
      delete example.limit;
    }
  }
  for (const key of schema.required) example[key] ??= `<${key}>`;
  return { example: { action, params: example }, ...(next_call && { next_call }) };
}

function parameterFeedback(error, code, action, inputSchema, params) {
  const field = code.startsWith('invalid_') ? code.slice(8) : '';
  const fields = error.fields || (inputSchema && Object.hasOwn(inputSchema.properties, field) ? [field] : []);
  const parameterProblem = code.startsWith('invalid_') || code === 'missing_required_argument' || code === 'client_request_id_required';
  const session = (parameterProblem || sessionAddressErrors.has(code) || code === 'native_setting_not_available')
    && inputSchema && sessionParameterFeedback(action, params, code, inputSchema);
  const recipe = parameterProblem && inputSchema && !session?.example
    && (quickExamples[action]?.[0]?.params ?? quickCalls.find(([, candidate]) => candidate === action)?.[2]);
  const rules = inputSchema && fieldRules(inputSchema, [...new Set([...fields, ...inputSchema.required.filter(key => !Object.hasOwn(params ?? {}, key))])]);
  return {
    ...(fields.length ? { fields } : {}),
    ...((code === 'missing_required_argument' || code === 'client_request_id_required') && { missing_fields: fields }),
    ...error[feedback],
    ...(inputSchema && parameterProblem && { ...(action && { action }),
      required_fields: inputSchema.required, allowed_fields: Object.keys(inputSchema.properties),
      ...(Object.keys(rules).length && { field_rules: rules }) }),
    ...(recipe && { example: { action, params: recipe } }),
    ...session,
  };
}

// Validate before projecting Hub receipt frames or creating a journal entry.
export function forwardedParameterFailure(action, params, original = params) {
  const inputSchema = describedByAction.get(action).inputSchema;
  try {
    parameterError(action, inputSchema, params);
    validateDetail(params);
    if (usesImplicitSessionAddress(action)) {
      const def = publicActionDefinition(action);
      const args = definitionArgs(def, params);
      if (!def.annotations.readOnlyHint) args.operation_id = randomUUID();
      checkArgs(def, args, { deferSessionAddress: true });
    }
    if (action === 'cancel_task' && params.cancel_ticket !== undefined) {
      const def = publicActionDefinition(action);
      checkArgs(def, { ...definitionArgs(def, params), operation_id: randomUUID() });
    }
    if (routedWriteActions.has(action) && (params.write_ticket !== undefined || params.recovery_ticket !== undefined)) {
      const { write_ticket, recovery_ticket } = params;
      if (!validRouteTicket(write_ticket) || recovery_ticket !== undefined && !validRouteTicket(recovery_ticket))
        fail('invalid_receipt_reference');
    }
    if (action === 'operation_status') {
      checkArgs(publicActionDefinition(action), params);
      if (params.client_request_id !== undefined && !isReceiptAction(params.action)) fail('invalid_receipt_reference');
    }
  } catch (error) {
    const code = publicErrorCode(error);
    return toolResult({ error: code, ...actionHint(action, code, original), ...parameterFeedback(error, code, action, inputSchema, original) }, true);
  }
}

function definitionArgs(def, input) {
  const args = Object.fromEntries(Object.keys(def.inputSchema.properties)
    .filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
  if (def.name === eventUpdate) args.action = input.op ?? input.action;
  if (def.name === 'approve_task') {
    if (args.decision !== undefined) args.decision = approvalAliases.get(args.decision) ?? args.decision;
    else if (args.kind === 'question' && args.answers_json !== undefined) args.decision = 'once';
  }
  return args;
}

async function normalizeCallArgs(action, args, device, settingBinding) {
  const def = publicActionDefinition(action);
  if (action === 'fusion_update') {
    const { op, action: alias, ...fields } = args;
    if (op && alias && op !== alias) fail('fusion_invalid_update', ['op']);
    if (!op && !alias) fail('missing_required_argument', ['op']);
    args = { ...fields, op: op ?? alias };
  }
  if (!usesImplicitSessionAddress(action)) {
    checkArgs(def, args);
    return normalizeMcpPaths(action, args);
  }
  checkArgs(def, args, { deferSessionAddress: true });
  let addressed = declaredSessionAddress(action, normalizeMcpPaths(action, args));
  if (needsSessionWindow(action, addressed)) {
    if (settingBinding) {
      if (!settingBinding.window_id) requestConflict(settingBinding);
      addressed.window_id = settingBinding.window_id;
    } else {
      const { resolveSessionWindow } = await import('../../core/mcp.mjs');
      addressed = { ...addressed, window_id: await resolveSessionWindow(device, addressed) };
    }
  }
  // Preserve the definition order used by existing explicit-window write bindings.
  const normalized = definitionArgs(def, addressed);
  if (settingBinding && settingBinding.fingerprint !== requestFingerprint(action, normalized)) requestConflict(settingBinding);
  checkArgs(def, normalized);
  return normalized;
}

export async function resolveForwardedSessionAddress(action, params, access) {
  if (!usesImplicitSessionAddress(action)) return params;
  const def = publicActionDefinition(action);
  const binding = await settingRequestBinding(access, action, params.client_request_id);
  return normalizeCallArgs(action, { ...definitionArgs(def, params), operation_id: randomUUID() }, access.device, binding);
}

export function forwardedSessionFailure(action, params, error) {
  if (!usesImplicitSessionAddress(action)) return undefined;
  const code = publicErrorCode(error);
  return toolResult({ error: code, ...(code === 'operation_id_conflict' && { operation_id: error.operationId }),
    ...parameterFeedback(error, code, action, describedByAction.get(action).inputSchema, params) }, true);
}

// Compare intent at the receiver where the real filesystem root and platform
// are known. Only routing/transport receipts use this internal digest.
export function needsPathIdentity(action, params) {
  return actionPolicy(action).transferIdentity
    || ['path', 'project_path', 'cwd'].some(field => typeof params?.[field] === 'string');
}

export function forwardedControlIdentity(action, params, transferIntent, session = params) {
  const { detail, client_request_id, ...input } = params;
  const canonical = normalizeMcpPaths(action, declaredSessionAddress(action, input));
  if (usesImplicitSessionAddress(action) && session.window_id !== undefined) canonical.window_id = session.window_id;
  if (transferIntent) {
    canonical.source_path = transferIntent.source_path;
    canonical.destination_path = transferIntent.destination_path;
  }
  return createHash('sha256').update(JSON.stringify(canonical, (_key, value) =>
    obj(value) ? Object.fromEntries(Object.keys(value).sort().map(field => [field, value[field]])) : value)).digest('hex');
}

function candidateReferences(code, candidates) {
  if (code !== 'ambiguous_reusable_session' || !Array.isArray(candidates)) return {};
  const fields = publicActionDefinition('submit_task').inputSchema.properties;
  const isReference = (value, field) => typeof value === 'string' && value.trim() !== ''
    && value.length <= fields[field].maxLength && !/[\x00-\x1f\x7f]/.test(value)
    && !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value) && !/^file:/i.test(value);
  return { candidates: candidates.slice(0, 20).filter(candidate => obj(candidate)
    && fields.app.enum.includes(candidate.app)
    && (isWindowlessTask(candidate.app, candidate.window_id) || isReference(candidate.window_id, 'window_id'))
    && isReference(candidate.thread_id, 'thread_id'))
    .map(({ app, window_id, thread_id }) => ({ app, window_id, thread_id })) };
}

const filePathErrors = new Set(['invalid_path', 'relative_path_required', 'workspace_escape', 'path_not_found']);
function nextRequestId(purpose, ...identity) {
  return purpose + '-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function actionHint(action, code, params) {
  if (code && action?.startsWith('gate_') && !['kernel_unavailable','operation_receipt_unconfirmed','operation_id_conflict'].includes(code)) {
    const lookup = code === 'gate_pending' || ['answer_conflict','human_answer_required','invalid_gate_answer'].includes(code);
    return { hint: code === 'answer_conflict' ? 'The first answer stands. Read it before continuing.'
      : code === 'human_answer_required' ? 'Wait for a signed reply from the paired operator. Do not approve on their behalf.'
        : 'Check the authorized target and gate selector. Use exactly one subject ID or copy a listed answer.',
      next_call: { name:'ra_read', arguments: lookup && params
        ? { action:'gate_status', params:Object.fromEntries(['gate_id','task_id','work_id'].filter(k => params[k]).map(k => [k,params[k]])) }
        : { action:'describe', params:{ action } } } };
  }
  const guide = orchestrationHint(action);
  if (guide && code) {
    const recover = ['kernel_unavailable','operation_receipt_unconfirmed','operation_id_conflict','client_request_id_conflict'].includes(code)
      && control.includes(action) && typeof params?.client_request_id === 'string';
    return { hint: recover ? 'Read the original receipt before taking further action.' : guide,
      next_call: { name: 'ra_read', arguments: recover
        ? { action: 'operation_status', params: { action, client_request_id: params.client_request_id } }
        : { action: 'describe', params: { action } } } };
  }
  if (action === 'fusion_submit' && ['fusion_controller_unavailable', 'fusion_controller_model_unavailable', 'fusion_controller_model_catalog_unavailable'].includes(code)) return {
    hint: 'Check controller availability in fusion_status and use a native model and effort supported by a ready controller, or resume the original run_id.',
  };
  if (action === 'fusion_submit' && code === 'native_fusion_tool_catalog_unconfirmed') return {
    hint: 'The native controller did not confirm its Fusion tool catalog. Check the installed release and controller MCP startup. After verification, inspect the original receipt and workspace for a work_id before any new authorized submission.',
  };
  if (action === 'read_session' && code === 'invalid_view' && params?.view && params.view !== 'history'
      && (params.limit !== undefined || params.before !== undefined)) {
    const { limit, before, ...input } = params;
    return { hint: 'Pagination applies to view=history only.',
      next_call: { name: 'ra_read', arguments: { action, params: input } } };
  }
  if (action === 'create_file' && code === 'parent_not_found') return {
    hint: 'The parent directory is missing. Set create_parents=true and use a new client_request_id, or select an existing directory.',
    ...(typeof params?.path === 'string' && { next_call: { name: 'ra_control', arguments: {
      action, params: { path: params.path, content: params.content, create_parents: true,
        client_request_id: nextRequestId('create-parents', params.client_request_id) },
    } } }),
  };
  if (action === eventUpdate && code === 'invalid_replay')
    return { hint: 'Pass replay="retained" or replay="from_now", or omit it for retained events.' };
  if (action === eventUpdate && code === 'invalid_op')
    return { hint: 'Pass op="subscribe", "unsubscribe", or "ack". A legacy action alias must agree with op.' };
  if (action === 'grep_files' && code === 'grep_glob_timeout') return {
    hint: 'Use a simple suffix glob or list the folder and search a narrower path.',
    ...(typeof params?.path === 'string' && { next_call: { name: 'ra_read',
      arguments: { action: 'list_files', params: { path: params.path } } } }),
  };
  if (action === 'submit_task' && code === 'native_task_scope_unsupported') return {
    hint: 'This driver does not enforce native_scope. Check scoped_execution on the target before choosing a native executor for a path-bounded task.',
    ...(params?.app && { next_call: { name: 'ra_read', arguments: { action: 'list_app_capabilities',
      params: { app: params.app, detail: true } } } }),
  };
  if (['transfer_file', 'manage_transfer'].includes(action) && code === 'transfer_authorization_lost') return {
    hint: 'Verify the original authorization for source read and destination write. For Fusion, also verify the work item delegation to the receiver. Look up the original request or transfer ID before retrying.',
  };
  if (action === 'transfer_file' && code === 'expected_sha256_mismatch') return {
    hint: 'expected_sha256 refers to the current destination version. For a new file omit it. For replacement, confirm the destination digest before using a new request ID.',
  };
  if (action === 'run_command' && code === 'invalid_command') return {
    hint: 'Verify the command against describe(run_command). For a longer script, use create_file and invoke it with a short command.',
  };
  if (action === 'run_command' && code === 'workspace_escape')
    return { hint: 'Choose cwd inside the paired root from list_devices. For a different root, ask the host owner to authorize it.' };
  if (code === 'path_not_directory') return { hint: action === 'grep_files'
    ? 'Pass a directory in path. To target a file, use read_file or search its parent directory with a glob.'
    : 'Pass an existing directory in the paired root.' };
  return {};
}

function workspaceHint(action, code) {
  if (action === 'create_file' && code === 'parent_not_found')
    return { hint: 'The parent directory is missing. Use an existing directory or create the parent before retrying with a new client_request_id.' };
  if (actionPolicy(action).workspaceFile && filePathErrors.has(code))
    return { hint: 'Use a path within the root returned by list_devices, either absolute or relative to that root. . selects the root directory.' };
  if (['open_terminal', 'run_command'].includes(action) && ['invalid_cwd', 'invalid_terminal_directory', 'path_not_found'].includes(code))
    return { hint: 'Use an existing target directory inside the authorized terminal scope. Set cwd to . for the paired root.' };
  return {};
}

function recoveryHint(code) {
  if (code === 'scope_required' || code === 'write_scope_required')
    return 'Use an existing control authorization or ask the owner to grant ra:control.';
  if (code === 'unsupported_tool_action' || code === 'native_operation_unsupported')
    return 'This action is unsupported on this connection or transport. Choose an advertised action.';
  if (code === 'native_workspace_untrusted')
    return 'The owner must trust this workspace in the native app before retrying.';
  if (code === 'fusion_response_expired') return 'Read fusion_status and use the current pending response after checking the user decision.';

  if (code === 'operation_failed') return 'Verify the target and input. If this write has a request ID, recover its receipt before retrying.';
  if (code === 'event_access_denied') return 'Use an owned task or a project inside the paired workspace. For an existing subscription, use its original connection.';
  if (code === 'invalid_event_parameters') return 'Use op=subscribe with task_id or project_path, op=unsubscribe with id, or op=ack with id, event_id and verification.';
  if (code === 'event_subscription_limit') return 'Reuse a live subscription or unsubscribe from a subscription you no longer need.';
  if (code === 'event_store_unavailable') return 'Check the event service and recover the original receipt before issuing a new request.';
  if (code === 'disk_space_required') return 'The host reports insufficient disk space. Free space before issuing a new write.';
  if (code === 'native_approval_mode_unsupported')
    return 'For continue_task_id or an explicit thread_id, omit approval_mode to retain existing native settings. Otherwise check list_app_capabilities for advertised approval_modes.';
  if (['windows_file_operation_failed', 'workspace_root_changed', 'root_unavailable'].includes(code))
    return 'Check the paired workspace root and its availability on the target.';
  if (code === 'expected_sha256_mismatch' || code === 'file_changed_before_write')
    return 'Read the current file and compare it with your intended edit. A new write requires a reviewed version.';
  if (code === 'patch_text_not_found') return 'Read the current lines and copy old_text exactly, including line endings.';
  if (code === 'patch_text_ambiguous') return 'Include more surrounding text in old_text to identify one occurrence.';
  if (code === 'history_cursor_expired' || code === 'native_history_cursor_invalid')
    return 'Read the latest page again without the history cursor.';
  if (['hub_unavailable', 'hub_offline', 'hub_local_authorization_required', 'peer_grant_required'].includes(code))
    return 'Use an authorized connection to the target or check the existing paired Hub registration and peer grant.';
  if (code === 'operation_id_conflict')
    return 'Recover the original operation. Its request ID is bound to a different input or operation.';
  if (['target_busy', 'session_busy_or_waiting', 'native_session_claimed', 'codex_backend_native_owner'].includes(code))
    return 'Check the exact native session and its owner. Wait for the original turn or choose a separately authorized idle session.';
  if (['native_operation_unsupported', 'native_adapter_not_connected', 'codex_backend_unavailable',
    'claude_sdk_unavailable', 'native_selection_adapter_unavailable'].includes(code))
    return 'Read list_app_capabilities for the app and the available native routes before selecting another action.';
  return undefined;
}

function safeReceipt(row) {
  const { candidates, preflight_rejected, frame, ...receipt } = row;
  const code = row.error && publicErrorCode(Error(row.error));
  const hint = actionHint(row.name, code).hint ?? recoveryHint(code);
  return { ...receipt, ...(code ? { error: code } : {}), ...candidateReferences(code, candidates),
    ...(!receipt.hint && hint && { hint }), ...workspaceHint(row.name, code),
    ...(obj(row.result) && row.result.error ? { result: safeReceipt(row.result) } : {}) };
}

const validRouteTicket = value => typeof value === 'string' && value.length <= 12000 && /^[A-Za-z0-9_-]+$/.test(value);

export const delegatedWrite = (action, params) => action === 'cancel_task' && params?.cancel_ticket !== undefined
  || routedWriteActions.has(action) && params?.write_ticket !== undefined;

function preparedIntent(action, params) {
  const { write_ticket, recovery_ticket, detail, ...intent } = params;
  parameterError(action, describedByAction.get(action).inputSchema, intent);
  validateDetail(params);
  return forwardedControlIdentity(action, intent);
}

const noFailureReceipt = new Set(['scope_required', 'write_scope_required', 'invalid_authority', 'device_pairing_revoked',
  'transfer_authorization_lost', 'durable_dispatch_not_authorized', 'workspace_authorization_changed', 'invalid_receipt_reference',
  'kernel_unavailable', 'journal_unavailable', 'operation_receipt_unconfirmed', 'request_cancelled', 'operation_in_progress']);

async function rejectedWriteReceipt(access, action, params, code, hint, options) {
  const { client_request_id } = params ?? {};
  if (!access.client || typeof client_request_id !== 'string' || !requestIdPattern.test(client_request_id)
      || noFailureReceipt.has(code) || !options.authorized() || options.signal?.aborted || delegatedWrite(action, params))
    return null;
  const fingerprint = createHash('sha256').update(JSON.stringify(['mcp rejected write', params], canonicalObject)).digest('hex');
  if (options.taskPort?.handles(action)) {
    return options.taskPort.rejectPublicWrite?.(access, { action, client_request_id, fingerprint, error: code, hint }, options);
  }
  const args = { operation_id: options.id || randomUUID(), rejected_input_sha256: fingerprint };
  let id = options.id;
  if (!id) {
    try { id = await reserveRequestId(access, action, client_request_id, args, {}); }
    catch (error) {
      if (error.message !== 'operation_id_conflict') throw error;
      return { id: error.operationId, conflict: true };
    }
  }
  try {
    const previous = await readOwnedOperation(access.device, id, options.operationOwner, access.client, action);
    if (previous) return { id, conflict: previous.hash !== fingerprint };
  } catch (error) { if (error.message !== 'operation_not_found') throw error; }
  if (!options.authorized() || options.signal?.aborted) return null;
  const owner = action === eventUpdate ? 'event-client:' + access.client : options.operationOwner;
  const row = operationFence(access.device, action, { operation_id: id },
    { ...options, publicCall: true, controllerClient: access.client, operationOwner: owner }, fingerprint);
  try {
    await writeCurrentOperation(id, { ...row, state: 'FAILED', preflight_rejected: true, error: code, hint, completedAt: row.at }, true);
  } catch (error) {
    const saved = await readOwnedOperation(access.device, id, options.operationOwner, access.client, action).catch(() => null);
    if (saved?.hash !== fingerprint) throw error;
  }
  return { id };
}

export async function persistForwardedRejection(access, action, params, result, options) {
  const payload = toolPayload(result);
  if (!payload?.error) return result;
  const hint = payload.hint ?? recoveryHint(payload.error)
    ?? 'Correct the reported input or target and use a new client_request_id for a different request.';
  const outcome = await rejectedWriteReceipt(access, action, params, payload.error, hint, options);
  if (!outcome) return result;
  if (outcome.conflict) return toolResult({ error: 'operation_id_conflict', operation: action, operation_id: outcome.id,
    hint: recoveryHint('operation_id_conflict') }, true);
  return toolResult({ ...payload, hint, state: 'FAILED', operation: action, operation_id: outcome.id }, true);
}

export async function dispatchCompact(access, name, envelope, { signal, authorized = () => true, source = 'mcp', operationOwner, pairedHub, eventCall, authorizeBackground, canonicalInput,
  allowAction = () => true, describedTools = eventCall ? eventToolDefinitions : compactDefinitions,
  loadTools = () => import('../../core/mcp.mjs'), onPreflightRejected, receiptTickets, taskPort, pairedAuthority, ticketRoute } = {}) {
  let def, inputSchema, id, mayHaveReserved = false, kernelWriteStarted = false;
  try {
    const reading = name === 'ra_read';
    if (!reading && name !== 'ra_control') fail('tool_not_found');
    if (reading ? !hasRead(access.scope) : !hasControl(access.scope)) fail('scope_required');
    if (!obj(envelope)) fail('invalid_args');
    const unknown = unexpectedFields(envelope, { action: true, params: true, });
    const rejectUnknown = () => {
      if (unknown.length) fail('invalid_args', undefined, fieldFeedback(unknown, 'arguments'));
    };
    const { action } = envelope;
    if (!Object.hasOwn(envelope, 'action')) fail('missing_required_argument', ['action']);
    const available = action => describedTools.some(tool => tool.inputSchema.properties.action.enum.includes(action))
      && allowAction(action) && (eventCall || !eventActions.has(action));
    if (reading && action === 'describe') {
      rejectUnknown();
      return describeActions(Object.hasOwn(envelope, 'params') ? envelope.params : {},
        describedTools, action => available(action) && (hasControl(access.scope) || read.includes(action) && !actionPolicy(action).localControl));
    }
    const retired = retiredAction(action, envelope.params);
    if (retired && !available(action)) return toolResult(retired);
    const selected = publicActionDefinition(action);
    if (!available(action) || !selected && action !== 'describe') {
      if (selected) fail('unsupported_tool_action', ['action']);
      fail('unknown_action', ['action']);
    }
    if (!selected || selected.annotations.readOnlyHint !== reading) {
      const correct_tool = selected?.annotations.readOnlyHint === false ? 'ra_control' : 'ra_read';
      fail('unknown_action', ['action'], { correct_tool, ...(correct_tool === 'ra_control' && !hasControl(access.scope) && { required_scope: 'ra:control' }) });
    }
    def = selected;
    if (actionPolicy(action).localControl && (!hasControl(access.scope) || pairedAuthority)) fail('scope_required');
    inputSchema = describedByAction.get(action).inputSchema;
    rejectUnknown();
    if (!reading && !Object.hasOwn(envelope, 'params')) fail('missing_required_argument', ['params']);
    let params = Object.hasOwn(envelope, 'params') ? envelope.params : {};
    parameterError(action, inputSchema, params);
    const session = expandSessionId(action, params);
    if (session.error) fail(session.error, ['session_id']);
    if (session.computer && session.computer !== computerId()) fail('invalid_session_ref', ['session_id']);
    params = session.params;
    validateDetail(params);
    if (params.recovery_ticket !== undefined && params.write_ticket === undefined) fail('invalid_receipt_reference');
    if (delegatedWrite(action, params)) {
      const cancel = action === 'cancel_task';
      if (cancel) checkArgs(def, { ...definitionArgs(def, params), operation_id: randomUUID() });
      else if (!validRouteTicket(params.write_ticket) ||
          params.recovery_ticket !== undefined && !validRouteTicket(params.recovery_ticket)) fail('invalid_receipt_reference');
      if (!authorized() || signal?.aborted) fail('device_pairing_revoked');
      if (!receiptTickets) fail('operation_not_found');
      const claim = receiptTickets.open(cancel ? params.cancel_ticket : params.write_ticket, cancel ? 'cancel' : 'write');
      if (claim.action !== action || claim.client_request_id !== params.client_request_id || cancel && claim.task_id !== params.task_id)
        fail('invalid_receipt_reference');
      if (!cancel && claim.intent !== preparedIntent(action, params)) fail('operation_id_conflict');
      if (params.recovery_ticket !== undefined &&
          receiptTickets.open(params.recovery_ticket).write_ref !== writeTicketReference(params.write_ticket))
        fail('invalid_receipt_reference');
      const original = { device: getValidDevice(claim.device), client: claim.client, scope: 'ra:control' };
      const routeRoot = workspaceRoot();
      const allowed = () => !signal?.aborted && authorized() && receiptTickets.valid(claim, routeRoot);
      if (!allowed()) fail('operation_not_found');
      const { cancel_ticket, write_ticket, recovery_ticket, ...input } = params;
      if (ticketRoute === 'fence') {
        const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
        return toolResult({
          ticket_owner: hash([claim.issuer, claim.device, claim.client]),
          ticket_intent: hash([action, cancel ? claim.task_id : claim.intent]),
        });
      }
      // The existing upload and source read tickets retain the original workspace and source channel.
      const transfer = action === 'manage_transfer';
      const transferTransport = transfer && input.action === 'resume' ? receiptTickets.originTransferTransport?.() : pairedHub;
      const readback = ticketRoute === 'receipt';
      const execute = () => dispatchCompact(original, readback ? 'ra_read' : name,
        readback ? { action: 'operation_status', params: { action, client_request_id: claim.client_request_id,
          ...(input.detail !== undefined && { detail: input.detail }) } } : { action, params: input },
        { signal, authorized: allowed, describedTools, allowAction, loadTools, taskPort, pairedHub: transferTransport,
          authorizeBackground: () => receiptTickets.valid(claim, routeRoot) && (!authorizeBackground || authorizeBackground()) });
      const delegated = await (transfer ? withPeerWorkspace(claim.workspace, execute) : execute());
      const result = toolPayload(delegated);
      if (result?.next_call?.arguments?.action !== 'operation_status') return delegated;
      const { next_call, ...status } = result;
      return toolResult({ ...status, next_action: 'operation_status',
        hint: 'Use the receipt_ticket issued with the execution ticket to query the original operation.' }, delegated.isError);
    }
    if (ticketRoute) fail('invalid_receipt_reference');
    if (action === 'operation_status' && (params.issue_receipt_ticket !== undefined ||
        params.issue_cancel_ticket !== undefined || params.receipt_ticket !== undefined || params.prepare_write !== undefined)) {
      checkArgs(def, params);
      if (!authorized() || signal?.aborted) fail('device_pairing_revoked');
      if (params.issue_receipt_ticket === true || params.issue_cancel_ticket === true || params.prepare_write !== undefined) {
        if (source !== 'mcp' || !receiptTickets || !isReceiptAction(params.action) ||
            !forwardableAction(params.action) || !available(params.action))
          fail('invalid_receipt_reference');
        if (!hasControl(access.scope)) fail('scope_required');
        let workspace_path;
        if (params.issue_cancel_ticket) {
          if (!taskPort?.handles(params.action)) fail('kernel_unavailable');
          const task = await taskPort.taskRow(access, params.task_id, { signal, authorized });
          if (!workspaceAllowsSession({ workspace: task.project })) fail('task_not_found');
          workspace_path = task.project;
          if (!authorized() || signal?.aborted) fail('device_pairing_revoked');
        }
        let intent;
        if (params.prepare_write !== undefined) {
          const { prepare_write: raw } = params;
          if (['write_ticket', 'recovery_ticket', 'client_request_id', 'operation_id'].some(key => Object.hasOwn(raw, key)))
            fail('invalid_receipt_reference');
          const input = { ...raw, client_request_id: params.client_request_id };
          intent = preparedIntent(params.action, input);
          try {
            const rust = taskPort?.handles(params.action);
            const bound = rust ? await taskPort.receiptBinding(access, params.action, params.client_request_id, { signal, authorized })
              : await getCurrentRequestKey(requestKeyDigest(access, params.action, params.client_request_id));
            if (bound.routed_intent !== intent) requestConflict(bound);
          } catch (error) {
            if (error.code !== 'ENOENT' && !(taskPort?.handles(params.action) && error.code === 'operation_not_found')) throw error;
          }
          if (params.action === 'manage_transfer') {
            const original = await readOwnedOperation(access.device, input.transfer_id, undefined, access.client, 'transfer_file');
            if (!original.transfer_intent) fail('transfer_not_found');
            workspace_path = path.dirname(original.transfer_intent.destination_path);
          } else if (params.action === 'submit_task' && typeof input.project_path === 'string') {
            workspace_path = localFilePath(normalizeMcpPaths(params.action, input).project_path);
          } else {
            const id = input.task_id ?? input.continue_task_id;
            if (!taskPort?.handles(params.action)) fail('kernel_unavailable');
            const task = await taskPort.taskRow(access, id, { signal, authorized });
            if (!workspaceAllowsSession({ workspace: task.project })) fail('task_not_found');
            workspace_path = task.project;
          }
          if (!authorized() || signal?.aborted) fail('device_pairing_revoked');
        }
        return toolResult(receiptTickets.issue(access, { ...params, intent, workspace_path }));
      }
      if (!receiptTickets) fail('operation_not_found');
      const claim = receiptTickets.open(params.receipt_ticket);
      const originalDevice = { id: claim.device };
      if (params.receipt_request !== undefined) {
        if (!claim.write_ref || claim.action !== 'submit_task'
            || params.receipt_request.client_request_id !== claim.client_request_id
            || preparedIntent(claim.action, params.receipt_request) !== claim.intent)
          fail('invalid_receipt_reference');
      }
      if (taskPort?.handles(claim.action)) {
        const original = { device: getValidDevice(claim.device), client: claim.client, scope: 'ra:read' };
        const options = { signal, authorized: () => !signal?.aborted && authorized() && receiptTickets.valid(claim) };
        let bind;
        try { bind = await taskPort.receiptBinding(original, claim.action, claim.client_request_id, options); }
        catch (error) {
          if (error.code === 'operation_not_found')
            return claim.write_ref ? toolResult({ ...toolPayload(hubUnknown()), write_ref: claim.write_ref }, true) : hubUnknown();
          throw error;
        }
        if (claim.write_ref && bind.routed_intent !== claim.intent || claim.task_id && bind.task_id !== claim.task_id)
          fail('invalid_receipt_reference');
        const read = () => taskPort.run(original, 'operation_status', { operation_id: bind.id }, options);
        const receipt = await observeReceipt(original, params, signal, options.authorized, read);
        return toolResult({ ...receipt, ...(claim.write_ref && { write_ref: claim.write_ref }) });
      }
      let row;
      try {
        const binding = await getCurrentRequestKey(requestKeyDigest(
          { device: originalDevice, client: claim.client }, claim.action, claim.client_request_id));
        if (claim.write_ref && binding.routed_intent !== claim.intent) fail('invalid_receipt_reference');
        row = await readOwnedOperation(originalDevice, binding.id, undefined, claim.client, claim.action);
        if (claim.task_id && row.task_id !== claim.task_id) fail('invalid_receipt_reference');
      } catch (error) {
        if (error.code === 'ENOENT' || error.message === 'operation_not_found')
          return claim.write_ref ? toolResult({ ...toolPayload(hubUnknown()), write_ref: claim.write_ref }, true) : hubUnknown();
        throw error;
      }
      if (!authorized() || signal?.aborted) fail('device_pairing_revoked');
      if ((row.name === 'cancel_task' || row.name === 'transfer_file' || claim.write_ref) && available(row.name)) {
        const tools = await loadTools();
        const original = { device: getValidDevice(claim.device), client: claim.client, scope: 'ra:read' };
        const allowed = () => !signal?.aborted && authorized() && receiptTickets.valid(claim);
        const read = () => tools.runTool(original.device, original.scope, 'operation_status', { operation_id: row.id },
          { receiptAction: claim.action, controllerClient: claim.client, observeCancelSettlement: true, authorized: allowed });
        const receipt = await observeReceipt(original, params, signal, allowed, read);
        return toolResult({ ...receipt, ...(claim.write_ref && { write_ref: claim.write_ref }) });
      }
      const { operation_owner, controller_client, transfer_intent, late_send, ...receipt } = operationReceipt(row);
      return toolResult({ ...presentReceipt(safeReceipt(receipt), params.detail), ...(claim.write_ref && { write_ref: claim.write_ref }) });
    }
    const responseView = payload => conditionalResult(action, presentResult(action, payload, params.detail), args);
    const respond = (payload, isError) => {
      const view = responseView(payload);
      if (action === 'get_task' && payload.gate_pending)
        view.next_call = { name:'ra_read', arguments:{ action:'gate_status', params:{ task_id:payload.task_id } } };
      else if (action === 'get_task' && canObserveTask(payload) && !payload.next_call)
        view.next_call = observationCall(action, { task_id: payload.task_id }, wait.maximum, view.version, params.detail);
      return toolResult(view, isError);
    };
    const taskReadView = result => {
      const view = safeReceipt(result);
      const { id, kind } = view.pending ?? {};
      if (action === 'get_task' && view.state === 'WAITING' && id && ['permission', 'question'].includes(kind)
          && hasControl(access.scope) && available('approve_task')) {
        const question = kind === 'question';
        if (!question) view.approval_policy = 'Coordinators may reject with a reason. Approve only with explicit user authorization.';
        view.next_call = { name: 'ra_control', ...(question && { required_fields: ['answers_json'] }),
          arguments: { action: 'approve_task', params: { task_id: view.task_id, request_id: id, kind,
            ...(!question && { decision: 'once' }),
            client_request_id: nextRequestId(question ? 'answer-question' : 'approve-once', view.task_id, id),
        } } };
      }
      return view;
    };
    let args = definitionArgs(def, params);
    const clientRequestId = params.client_request_id;
    if (Object.hasOwn(params, 'client_request_id') && (typeof clientRequestId !== 'string' || !requestIdPattern.test(clientRequestId)))
      fail('invalid_client_request_id', ['client_request_id']);
    const sessionPolicy = Object.hasOwn(params, 'session_policy') ? params.session_policy : 'reuse';
    if (!policy.enum.includes(sessionPolicy)) fail('invalid_session_policy', ['session_policy']);
    if (Object.hasOwn(params, 'continue_task_id') && (typeof params.continue_task_id !== 'string'
        || !new RegExp(def.inputSchema.properties.operation_id.pattern).test(params.continue_task_id)))
      fail('invalid_continue_task_id', ['continue_task_id']);
    const ms = action === 'get_task' && Object.hasOwn(params, 'wait_ms') ? params.wait_ms : 0;
    if (!Number.isInteger(ms) || ms < 0 || ms > wait.maximum) fail('invalid_wait_ms', ['wait_ms']);
    if (action === 'update_event_subscription' && obj(args.verification))
      args.verification = Object.fromEntries(Object.entries(args.verification).sort(([a], [b]) => a.localeCompare(b)));
    if (!reading) args.operation_id = randomUUID();
    if (!authorized()) fail('device_pairing_revoked');
    if (action === 'list_nodes') {
      checkArgs(def, args);
      const local = { computer_id: computerId(), alias: computerName(), local: true, online: true,
        effective_access: hasControl(access.scope) ? 'control' : 'read', root: workspaceRoot(), capability_state: 'unknown' };
      const { app, targets } = args;
      const localSelected = !targets || targets.includes(local.computer_id) || targets.includes(local.alias);
      const scope = hasControl(access.scope) ? 'ra:read ra:control' : 'ra:read';
      const canProbe = app && localSelected && available('list_app_capabilities')
        && definitionForAction('list_app_capabilities').inputSchema.properties.app.enum.includes(app);
      const remote = pairedHub?.describe?.(access.device)?.state === 'online'
        && toolPayload(await pairedHub.invokePeer(access.device, { tool: 'ra_read', action, params: args,
          local_actor: hubLocalActor(access.device.id, access.client), task_scope: scope }, { signal, scope }));
      if (canProbe) {
        const { runTool } = await loadTools();
        const catalog = await runTool(access.device, access.scope, 'list_app_capabilities', { app }, { signal, authorized });
        const entry = catalog.apps?.[app];
        if (entry?.service_available != null) {
          local.capability_state = 'observed';
          local.observed_at = entry.runtime_availability?.observed_at;
          local.ready_apps = entry.service_available ? [app] : [];
          local.applications = [{ app, ready: entry.service_available,
            can_create_task: local.effective_access === 'control' && entry.can_create_task,
            ...(local.effective_access === 'control' && entry.scoped_execution && { scoped_execution: true }) }];
        }
      }
      const localRows = localSelected ? filterNodeViews([local], args) : [];
      if (!authorized()) fail('device_pairing_revoked');
      return toolResult({ nodes: [...localRows, ...(remote?.nodes ?? []).map(row => ({ ...row, execution_surface: 'hub' }))],
        ...(remote?.error && { partial: true }) });
    }
    const rust = taskPort?.handles(action);
    const rules = actionPolicy(action);
    if (!rust && (rules.localControl || rules.receipt === 'task' || rules.projection?.startsWith('task')))
      fail('kernel_unavailable');
    const tools = rust ? null : await loadTools();
    if (action === 'submit_task') {
      const missing = ['app', 'project_path'].filter(key => !Object.hasOwn(args, key));
      if (missing.length) {
        if (!params.continue_task_id) fail('missing_required_argument', missing);
        const defaults = await taskPort.continuationDefaults(access, params.continue_task_id, { signal, authorized, operationOwner, pairedAuthority });
        args = definitionArgs(def, { ...defaults, ...args });
      }
    }
    const settingBinding = await settingRequestBinding(access, action, clientRequestId);
    args = await normalizeCallArgs(action, args, access.device, settingBinding);
    if (!authorized()) fail('device_pairing_revoked');
    const options = { compact: true, publicCall: true, sessionPolicy, continuation: params.continue_task_id, signal, authorized,
      controllerClient: access.client, hubEventOwner: access.hub_event_owner, feedbackContext: access.feedback_context, clientRequestId, source, operationOwner, pairedHub, eventCall, authorizeBackground, pairedAuthority,
      beforeKernelWrite: () => { kernelWriteStarted = true; } };
    if (action === 'fusion_submit' && taskPort?.fusionAuthority)
      options.fusionAuthority = () => taskPort.fusionAuthority(access, options);
    if (taskPort?.dispatchSlots && ['get_host_resources', 'list_cluster_overview', 'list_app_capabilities'].includes(action))
      options.dispatchSlots = app => taskPort.dispatchSlots(access, app, options);
    if (action === 'list_app_capabilities' && (args.project_path !== undefined || args.settings_check)) {
      if (!taskPort?.resolveProject) fail('kernel_unavailable');
      options.selectedProject = await taskPort.resolveProject(access, args.project_path ?? workspaceRoot(), options);
      if (!authorized()) fail('device_pairing_revoked');
    }
    if (!rust && action === 'operation_status' && clientRequestId !== undefined) {
      if (!isReceiptAction(args.action) || !access.client) fail('invalid_receipt_reference');
      args.operation_id = await lookupOperationId(access, args.action, clientRequestId);
      options.receiptAction = args.action;
      delete args.action;
      delete args.client_request_id;
    }
    if (action === 'transfer_file') {
      const transfer = await import('../../http/transfer/agent.mjs');
      options.transferIntent = await transfer.prepareAgentTransfer({ device: access.device, pairedHub, args, authorized, signal });
    }
    if (canonicalInput && canonicalInput !== forwardedControlIdentity(action, params, options.transferIntent, args))
      fail('workspace_authorization_changed');
    if (!reading && routedWriteActions.has(action)) options.routedIntent = preparedIntent(action, params);
    if (!reading && !rust) {
      mayHaveReserved = true;
      args.operation_id = id = settingBinding?.id ?? await reserveRequestId(access, action, clientRequestId, args, options);
    }
    let result;
    if (settingBinding) {
      try {
        result = await tools.runTool(access.device, access.scope, 'operation_status', { operation_id: id },
          { ...options, receiptAction: action });
      } catch (error) {
        if (error.message !== 'operation_not_found') throw error;
        if (!authorized()) fail('device_pairing_revoked');
      }
    }
    if (rust) {
      const run = () => taskPort.run(access, action, args, options);
      if (!reading) mayHaveReserved = true;
      if (action === 'operation_status') return toolResult(await observeReceipt(access, params, signal, authorized, run, options));
      result = ms ? await pollObservation(access, {
        taskId: args.task_id, ms, signal, authorized, read: run, fallback: () => taskPort.storedTask(access, args.task_id, options),
        shouldWait: task => params.if_version ? canObserveTask(task) && responseView(taskReadView(task)).unchanged : active(task),
      }) : await run();
      if (action.startsWith('mail_')) return toolResult(result);
      if (!reading) id = result.id;
    } else {
      const run = () => tools.runTool(access.device, access.scope, action, args, options);
      if (action === 'operation_status') return toolResult(await observeReceipt(access, params, signal, authorized, run, options));
      result ??= await run();
    }
    if (reading) {
      if (args.task_id) rememberFeedbackContext(access.device.id, access.client, action, { task_id: args.task_id, state: result.state });
      if (!hasControl(access.scope)) {
        if (action === 'list_app_capabilities' && result.apps)
          result = { ...result, apps: Object.fromEntries(Object.entries(result.apps).map(([app, row]) => [app, readOnlyAppView(row)])) };
        if (action === 'get_host_resources' && result.agents)
          result = { ...result, agents: result.agents.map(readOnlyAppView) };
        if (action === 'list_cluster_overview' && result.nodes)
          result = { ...result, nodes: result.nodes.map(node => ({ ...node,
            ...(node.agents && { agents: node.agents.map(readOnlyAppView) }) })) };
      }
      if (['get_task', 'read_task_output'].includes(action)) return respond(taskReadView(result));
      if (action === 'list_sessions')
        return respond({ ...result, sessions: result.sessions.map(row => projectSessionId(computerId(), row)) });
      if (action === 'list_tasks') return respond({ ...result, tasks: result.tasks.map(safeReceipt) });
      if (action === 'phone_screenshot' && result.image) {
        return toolResult({ screen: result.screen }, false, [{ type: 'image', mimeType: 'image/jpeg', data: result.image }]);
      }
      return respond(result);
    }
    if (!rust && clientRequestId) {
      try { archiveRequestKey(requestKeyDigest(access, action, clientRequestId), result); }
      catch (error) { console.error('[ra-mcp] request binding archive', id, error.code || 'archive_failed'); }
    }
    rememberFeedbackContext(access.device.id, access.client, action, {
      operation_id: result.id, task_id: result.task_id || result.result?.task_id, state: result.state, error: result.error,
    });
    const failed = ['FAILED', 'UNKNOWN', 'BLOCKED'].includes(result.state);
    const response = presentReceipt(safeReceipt(result), params.detail);
    if (result.error) {
      const hint = recoveryHint(response.error);
      Object.assign(response, hint && { hint }, workspaceHint(action, result.error), actionHint(action, result.error, params));
    }
    if (['save_file', 'patch_file'].includes(action) && ['expected_sha256_mismatch', 'file_changed_before_write'].includes(result.error))
      response.next_call = { name: 'ra_read', arguments: { action: 'read_file', params: { path: args.path } } };
    if (action === 'set_session_setting' && result.state === 'FAILED') {
      if (sessionAddressErrors.has(result.error) || result.error === 'native_setting_not_available')
        Object.assign(response, sessionParameterFeedback(action, params, result.error, inputSchema, true));
      if (result.error === 'native_setting_not_available' || result.error === 'native_settings_receipt_unconfirmed') {
        const { app, window_id, project_path, thread_id, kind } = args;
        response.next_call = { name: 'ra_read', arguments: { action: 'read_session', params: { app, window_id,
          ...(project_path !== undefined && { project_path: params.project_path }), thread_id, view: 'settings', kind } } };
      }
    }
    if (result.state === 'UNKNOWN' && response.next_action !== 'resume_transfer')
      response.next_call = { name: 'ra_read', arguments: { action: 'operation_status', params: { action, client_request_id: clientRequestId } } };
    if (!response.next_call && action === 'transfer_file' && canObserveReceipt(result)) {
      const { version } = conditionalResult('operation_status', response, {});
      response.next_call = observationCall('operation_status', { operation_id: response.operation_id }, wait.maximum, version, params.detail);
    }
    if (!response.next_call && action === 'manage_transfer' && result.result?.state === 'RUNNING' && result.result.transfer_id)
      response.next_call = observationCall('operation_status', { operation_id: result.result.transfer_id }, wait.maximum, undefined, params.detail);
    if (action === 'approve_task') response.approval_policy = 'Coordinators may reject with a reason. Approve only with explicit user authorization.';
    if (action === 'gate_create' && response.result?.gate_id) response.next_call = {
      name:'ra_read', arguments:{ action:'gate_status', params:{ gate_id:response.result.gate_id } } };
    if (!failed) feedbackGuidance(response, access, options);
    if (!response.next_call && response.task_id && ['submit_task', 'retry_task'].includes(action)
        && (canObserveTask(result.result) || canObserveTask(result.current_task)))
      response.next_call = observationCall('get_task', { task_id: response.task_id }, wait.maximum, undefined, params.detail);
    return toolResult(response, failed);
  } catch (error) {
    let code = signal?.aborted ? 'request_cancelled' : publicErrorCode(error);
    const topLevel = !inputSchema || error[feedback]?.field_scope === 'arguments';
    const envelopeSchema = describedTools.find(tool => tool.name === name)?.inputSchema;
    let operationId = id || (code === 'operation_id_conflict' ? error.operationId : undefined);
    let recorded = false;
    if (def && name === 'ra_control' && isReceiptAction(def.name) && !def.name.startsWith('mail_')
        && (!kernelWriteStarted || error.retry === 'none') && (code !== 'operation_id_conflict' || !operationId)) {
      const hint = actionHint(def.name, code, envelope.params).hint ?? workspaceHint(def.name, code).hint ?? recoveryHint(code)
        ?? 'Correct the reported input or target and use a new client_request_id for a different request.';
      try {
        const outcome = await rejectedWriteReceipt(access, def.name, envelope.params, code, hint, {
          signal, authorized, source, operationOwner, taskPort, pairedAuthority, id,
        });
        if (outcome) {
          operationId = outcome.id;
          if (outcome.conflict) code = 'operation_id_conflict';
          else recorded = true;
        }
      } catch (journalError) {
        console.error('[ra-mcp] rejected write receipt:', journalError.code || journalError.message);
      }
    }
    rememberFeedbackContext(access.device?.id, access.client, envelope?.action, {
      operation_id: operationId, task_id: envelope?.params?.task_id, error: code,
    });
    if (name === 'ra_control' && !mayHaveReserved && !recorded && !signal?.aborted) onPreflightRejected?.();
    const lostBinding = envelope?.action === 'operation_status' && code === 'operation_not_found';
    const hint = name === 'ra_read'
      ? code === 'unsupported_peer_action' ? 'Use this read without computer_id on the connected Relay, or describe the reads available for the target.'
        : code === 'operation_failed' ? 'Verify the target and input, then retry the read.'
        : ['operation_id_conflict', 'expected_sha256_mismatch', 'file_changed_before_write'].includes(code) ? undefined : recoveryHint(code)
      : recoveryHint(code);
    const nextCall = (tool, operation, params) => ({ name: tool, arguments: { action: operation, params,
      ...(envelope?.computer_id && { computer_id: envelope.computer_id }) } });
    let next_call;
    if (error[feedback]?.correct_tool && obj(envelope?.params)) {
      const tool = error[feedback].correct_tool;
      if (tool === 'ra_read' || hasControl(access.scope))
        next_call = nextCall(tool, envelope.action, envelope.params);
    } else if (obj(envelope?.params) && ['task_cursor_stale', 'session_cursor_stale', 'history_cursor_expired', 'native_history_cursor_invalid'].includes(code)) {
      const { cursor, before, ...filters } = envelope.params;
      next_call = nextCall('ra_read', envelope.action, filters);
    }
    if (code === 'kernel_unavailable' && error.retry === 'query_original' && envelope?.params?.client_request_id)
      next_call = nextCall('ra_read', 'operation_status', { action: envelope.action, client_request_id: envelope.params.client_request_id });
    return toolResult({ error: code, ...(code === 'kernel_unavailable' && { retry: error.retry || 'same_request' }),
      ...(phoneBlockReasons.has(code) ? { state: 'BLOCKED' } : {}),
      ...(lostBinding && { state: 'UNKNOWN', next_action: 'review_unconfirmed_operation',
        hint: 'Check the original connection and request ID, then verify the outcome before issuing another write.' }),
      ...(operationId ? { operation_id: operationId, ...(def && { operation: def.name }) } : {}),
      ...(recorded && { state: 'FAILED', hint: 'Correct the reported input or target and use a new client_request_id for a different request.' }),
      ...(hint && { hint }),
      ...(next_call && { next_call }),
      ...(code === 'unknown_action' && { catalog: catalogForTools(describedTools) }),
      ...candidateReferences(code, error.candidates),
      ...workspaceHint(def?.name, code),
      ...actionHint(def?.name, code, envelope?.params),
      ...(code === 'task_cursor_stale' || code === 'session_cursor_stale'
        ? { hint: 'Restart from the first page without cursor; keep the intended filters.' } : {}),
      ...(code === 'session_not_found_or_remote' && def?.name === 'read_session'
        ? { hint: 'Verify the native address on this computer. If the application no longer exposes the session, use read_task_output with the original task_id.' } : {}),
      ...(!mayHaveReserved && parameterFeedback(error, code, def?.name,
        topLevel ? envelopeSchema : inputSchema, topLevel ? envelope : envelope?.params)) }, true);
  }
}
