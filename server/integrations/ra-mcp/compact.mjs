import { timing } from '../../task-timing.mjs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REQUEST_BINDING_DIR, readClientRequestBinding, archiveClientRequestBinding } from './operation-archive.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { definitions, eventActions, checkArgs, acceptsClientRequestId, clientRequestIdSchema } from './schemas.mjs';
import { isWindowlessTask } from '../../agents/definitions.mjs';
import { publicErrorCode } from './errors.mjs';
import { phoneBlockReasons } from '../../phone/safety.mjs';
import { RA_MCP_GUIDANCE } from '../../fusion/contract.mjs';
import { actionCatalogMetadata } from './protocol.mjs';
import { agentQueryDefaults, agentResult, hasResultView, resultViewSchema } from './result-view.mjs';
import { isDesktopAction } from '../../hub/protocol.mjs';

const byAction = new Map(definitions.map(def => [def.name, def]));
const read = definitions.filter(def => def.annotations.readOnlyHint === true).map(def => def.name);
const control = definitions.filter(def => def.annotations.readOnlyHint === false).map(def => def.name);
if (read.length + control.length !== byAction.size || byAction.size !== definitions.length || byAction.has('describe'))
  throw new Error('invalid_mcp_action_registry');

const taskActions = new Set(['create_task', 'submit_task']);
const policy = { type: 'string', enum: ['reuse', 'new'], default: 'reuse' };
const wait = { type: 'integer', minimum: 0, maximum: timing('task_long_poll'), default: 0 };

function schemaFor(def) {
  const input = def.inputSchema;
  const properties = { ...input.properties };
  let required = [...input.required];
  if (acceptsClientRequestId(def)) {
    properties.client_request_id = clientRequestIdSchema;
    required = required.filter(key => key !== 'operation_id');
  }
  if (taskActions.has(def.name)) {
    properties.session_policy = policy;
    properties.continue_task_id = { ...input.properties.operation_id };
  }
  if (def.name === 'get_task') properties.wait_ms = wait;
  if (hasResultView(def.name)) properties.response_view = resultViewSchema;
  return { ...input, properties, required };
}

const actionDescriptions = definitions.map(def => ({
  action: def.name, description: def.description, readOnlyHint: def.annotations.readOnlyHint, inputSchema: schemaFor(def),
}));
const describedByAction = new Map(actionDescriptions.map(description => [description.action, description]));

function signature({ action, readOnlyHint, inputSchema }) {
  return action + '(' + Object.keys(inputSchema.properties)
    .filter(key => readOnlyHint || inputSchema.required.includes(key) || !['operation_id', 'client_request_id'].includes(key))
    .map(key => key + (inputSchema.required.includes(key) ? '' : '?')).join(',') + ')';
}

const hubComputerAddressing = 'Place computer_id beside action and params.';
const addressing = {
  relay: {
    guidance: 'This direct Relay connection already selects the computer. Omit computer_id from the call and its params.',
    devicesGoal: 'Read this computer’s identity and file root',
  },
  hub: {
    guidance: 'This Hub can address multiple computers. Omit computer_id for Hub-wide list_devices, list_cluster_overview and describe. ' + hubComputerAddressing,
    devicesGoal: 'Find Hub computers. Call list_devices with a target for its file root',
  },
  forwarded: {
    guidance: 'This catalog describes the computer selected through the Hub. Keep the same target on subsequent calls to this computer. ' + hubComputerAddressing,
    devicesGoal: 'Read the selected computer’s identity and file root using its Hub target',
  },
};

function toolDefinitions(topology, includeEvents = false) {
  return [true, false].map(readOnlyHint => {
    const actions = (readOnlyHint ? read : control).filter(action => (topology === 'relay' || isDesktopAction(action))
      && (includeEvents || !eventActions.has(action)));
    const securitySchemes = [{ type: 'oauth2', scopes: [readOnlyHint ? 'ra:read' : 'ra:control'] }];
    const summary = readOnlyHint
      ? 'Discover executors, search/read files and recover tasks. Use describe(view=quick) for recipes, describe(action, view=quick) for one recipe, or describe(action) for its full schema. Resume with list_tasks(response_view=agent).'
      : 'Run commands or submit authorized tasks. For submit_task use app, project_path, prompt, client_request_id and response_view=agent. RA reuses matching idle sessions. On an uncertain reply look up the original operation.';
    const hubHint = topology !== 'hub' ? '' : readOnlyHint
      ? ' Use operation_status with operation_id or action and client_request_id to query the original receipt.'
      : ' Supply a stable operation_id or client_request_id for writes.';
    return {
      name: readOnlyHint ? 'ra_read' : 'ra_control',
      description: addressing[topology].guidance + ' ' + summary + hubHint,
      securitySchemes,
      _meta: { securitySchemes },
      annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: true },
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { action: { type: 'string', enum: readOnlyHint ? [...actions, 'describe'] : actions }, params: { type: 'object' },
          ...(topology === 'hub' && { computer_id: { type: 'string', pattern: '^[a-f0-9]{16}$',
            description: 'Target from list_devices. Omit for Hub-wide discovery.' } }) },
        required: readOnlyHint ? ['action'] : ['action', 'params'],
      },
    };
  });
}
export const compactDefinitions = toolDefinitions('relay');
export const eventToolDefinitions = toolDefinitions('relay', true);
export const hubToolDefinitions = toolDefinitions('hub');
export const forwardedToolDefinitions = toolDefinitions('forwarded');

function addressingForTools(tools) {
  if (tools === forwardedToolDefinitions) return addressing.forwarded;
  return tools.some(tool => Object.hasOwn(tool.inputSchema.properties, 'computer_id')) ? addressing.hub : addressing.relay;
}

export const mcpGuidance = tools => addressingForTools(tools).guidance + '\n' + RA_MCP_GUIDANCE;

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

const agent = { response_view: 'agent' };
const quickCalls = [
  [null, 'list_devices'],
  ['Check native readiness and supported submission modes', 'list_app_capabilities', { view: 'summary' }],
  ['Find matching lines', 'grep_files', { path: '.', pattern: '<search text>', max_matches: 20 }],
  ['Read inclusive lines. Repeat with if_sha256 to skip unchanged text', 'read_file', { path: 'README.md', start_line: 1, end_line: 40 }],
  ['Run a short command at the paired root', 'run_command', { cwd: '.', command: 'git status --short', client_request_id: '<new stable request ID>' }],
  ['Submit an authorized task. RA reuses a matching idle session by default', 'submit_task',
    { app: 'codex', project_path: '<absolute project path>', prompt: '<goal and acceptance>', client_request_id: '<new stable request ID>', ...agent }],
  ['Read task summaries and scheduler slots', 'list_tasks', agent],
  ['Recover an existing event subscription', 'list_event_subscriptions'],
  ['Pull without acknowledging. Omit cursor to replay unhandled events', 'pull_events', { id: '<subscription id>' }],
  ['Subscribe by project or task. For ACK and unsubscribe see the focused quick guide', 'update_event_subscription',
    { action: 'subscribe', project_path: '<absolute project path>' }],
  ['Read current task state or pending native approval', 'get_task', { task_id: '<task_id>', ...agent }],
  ['Read bounded output. Repeat with if_version to skip unchanged text', 'read_task_output', { task_id: '<task_id>', ...agent }],
  ['Read a Codex native history page. Use its next_before for earlier messages', 'read_session',
    { app: 'codex', window_id: 'backend', thread_id: '<thread_id>', limit: 10, ...agent }],
  ['Find the original receipt. Use get_task for current state', 'operation_status',
    { action: 'submit_task', client_request_id: '<original request ID>', ...agent }],
];

const quickExamples = {
  update_event_subscription: [
    { goal: 'Subscribe to project task events', params: { action: 'subscribe', project_path: '<absolute project path>' } },
    { goal: 'Confirm handling after verifying the result', params: { action: 'ack', id: '<subscription id>', event_id: '<event_id>',
      verification: { ack_ref: '<from pull_events>', evidence: '<what you checked or recorded>' } } },
  ],
  manage_session: [
    { goal: 'Rename a Codex backend session if advertised by list_session_actions',
      params: { action: 'rename', app: 'codex', window_id: 'backend', thread_id: '<thread_id>',
        name: '<new title>', client_request_id: '<new stable request ID>' } },
  ],
};

function surfaceDescription(entry, available) {
  if (entry.action !== 'operation_status') return entry;
  const { properties } = entry.inputSchema;
  return { ...entry, inputSchema: { ...entry.inputSchema, properties: { ...properties,
    action: { ...properties.action, enum: properties.action.enum.filter(available) },
  } } };
}

function surfaceDescriptions(tools, allowed = () => true) {
  const names = new Set(tools.flatMap(tool => tool.inputSchema.properties.action.enum));
  return actionDescriptions.filter(entry => names.has(entry.action) && allowed(entry.action))
    .map(entry => surfaceDescription(entry, action => names.has(action)));
}

function describeContract(actions, tools) {
  const names = new Set(actions.map(entry => entry.action));
  const inputSchema = { type: 'object', additionalProperties: false, required: [], properties: {
    action: { type: 'string', enum: [...names] },
    view: { type: 'string', enum: ['quick'] },
  } };
  const quick_start = quickCalls.filter(([, action]) => names.has(action)).map(([goal, action, params]) => ({
    goal: goal ?? addressingForTools(tools).devicesGoal,
    tool: byAction.get(action).annotations.readOnlyHint ? 'ra_read' : 'ra_control', action, ...(params && { params }),
  }));
  return { action: 'describe', readOnlyHint: true, inputSchema, guidance: mcpGuidance(tools), quick_start };
}

export function catalogActionDescriptions(tools) {
  const actions = surfaceDescriptions(tools);
  const described = describeContract(actions, tools);
  const examples = Object.fromEntries(actions.filter(entry => quickExamples[entry.action])
    .map(entry => [entry.action, quickExamples[entry.action]]));
  return [...actions, { ...described, examples }];
}

const catalogCache = new WeakMap();
export function catalogForTools(tools) {
  if (!catalogCache.has(tools)) catalogCache.set(tools, actionCatalogMetadata(catalogActionDescriptions(tools), tools));
  return catalogCache.get(tools);
}

export function describeActions(params, tools, allowed, legacyIndex) {
  const actions = surfaceDescriptions(tools, allowed);
  const catalog = catalogForTools(tools);
  const { inputSchema, guidance, quick_start } = describeContract(actions, tools);
  try {
    parameterError(inputSchema, params);
    if (Object.hasOwn(params, 'view') && params.view !== 'quick') fail('invalid_view', ['view']);
    if (Object.hasOwn(params, 'action')) {
      const detail = actions.find(entry => entry.action === params.action);
      if (!detail) fail('unknown_action', ['action']);
      if (params.view === 'quick') {
        const recipe = quick_start.find(entry => entry.action === detail.action);
        return resultPacket({ action: detail.action, description: detail.description,
          ...(!recipe && !quickExamples[detail.action] && { signature: signature(detail) }),
          examples: quickExamples[detail.action] ?? (recipe ? [{ goal: recipe.goal, params: recipe.params ?? {} }] : []),
          tool: detail.readOnlyHint ? 'ra_read' : 'ra_control', catalog });
      }
      return resultPacket({ ...detail, catalog });
    }
    return resultPacket({ guidance, catalog, quick_start,
      ...(params.view !== 'quick' && { actions: legacyIndex ?? actions.map(entry => ({
        action: entry.action, signature: signature(entry), readOnlyHint: entry.readOnlyHint,
      })) }) });
  } catch (error) {
    const code = publicErrorCode(error);
    return resultPacket({ error: code, ...(error.fields && { fields: error.fields }), ...error[feedback],
      ...(code.startsWith('invalid_') && { action: 'describe', inputSchema }) }, true);
  }
}
const active = task => ['RUNNING', 'ACKNOWLEDGED', 'STARTING', 'CREATED', 'SUBMITTING'].includes(task.state)
  && !task.pending && !task.waiting;
const readsInFlight = new Map();
const waitingByDevice = new Map();
let waiterCount = 0;

async function pollTask(access, args, ms, signal, authorized) {
  const key = access.device.id + '\0' + args.task_id;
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
  try {
    const { runTool } = await import('./tools.mjs');
    let snapshot;
    while (true) {
      recheck();
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      let pending = readsInFlight.get(key);
      if (!pending) {
        if (readsInFlight.size >= 24 || [...readsInFlight.keys()].filter(value => value.startsWith(access.device.id + '\0')).length >= 4)
          fail('task_poll_busy');
        const readOnce = runTool(access.device, access.scope, 'get_task', args);
        pending = readOnce.finally(() => readsInFlight.delete(key));
        readsInFlight.set(key, pending);
      }
      // Periodic auth checks are independent of the native read duration.
      while (!snapshot || active(snapshot)) {
        const budget = Math.max(0, Math.min(timing('task_long_poll_auth'), deadline - performance.now()));
        const reply = await Promise.race([pending.then(task => ({ task })),
          delay(budget, null, { signal: stop })]);
        recheck();
        if (reply) { snapshot = reply.task; break; }
        if (deadline <= performance.now()) break;
      }
      if (snapshot && !active(snapshot)) return snapshot;
      if (deadline <= performance.now()) break;
      await delay(Math.max(0, Math.min(timing('task_long_poll_read'), deadline - performance.now())), null, { signal: stop });
    }
    recheck();
    const { getStoredTask } = await import('./tasks.mjs');
    return { ...(snapshot || getStoredTask(access.device, args.task_id)),
      timed_out: true, ...(snapshot ? {} : { fresh: false }) };
  } finally {
    controller.abort();
    waiterCount--;
    const remaining = waitingByDevice.get(access.device.id) - 1;
    if (remaining) waitingByDevice.set(access.device.id, remaining);
    else waitingByDevice.delete(access.device.id);
  }
}

function requestBindingPath(access, action, clientRequestId) {
  const digest = createHash('sha256').update(JSON.stringify([
    'remote-agent-mcp-operation-v2', access.client, access.device.id, action, clientRequestId,
  ])).digest('hex');
  return path.join(REQUEST_BINDING_DIR, digest);
}

function lookupOperationId(access, action, clientRequestId) {
  if (typeof clientRequestId !== 'string' || !requestIdPattern.test(clientRequestId))
    fail('invalid_client_request_id');
  const target = requestBindingPath(access, action, clientRequestId);
  try { return readClientRequestBinding(target).id; }
  catch (error) {
    if (error.code === 'ENOENT') fail('operation_not_found');
    throw error;
  }
}

function reserveRequestId(access, action, clientRequestId, args, explicit, options) {
  const { operation_id: proposed, ...parameters } = args;
  if (!clientRequestId) return proposed;
  const fingerprint = createHash('sha256').update(JSON.stringify([
    parameters, ...(taskActions.has(action) ? [options.sessionPolicy, options.continuation ?? null] : []),
  ])).digest('hex');
  const target = requestBindingPath(access, action, clientRequestId);
  const directory = path.dirname(target);
  const binding = () => {
    const saved = readClientRequestBinding(target);
    if (saved.fingerprint !== fingerprint || explicit && saved.id !== proposed)
      throw Object.assign(Error('operation_id_conflict'), { operationId: saved.id });
    return saved.id;
  };
  try { return binding(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ id: proposed, fingerprint }), { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(tmp, target); }
    catch (error) {
      if (error.code === 'EEXIST') return binding();
      throw error;
    }
    return proposed;
  } finally { fs.rmSync(tmp, { force: true }); }
}

function parameterError(input, params) {
  if (!obj(params)) fail('invalid_args', ['params'], { field_scope: 'arguments' });
  const unknown = unexpectedFields(params, input.properties);
  if (unknown.length) fail('invalid_args', undefined, fieldFeedback(unknown, 'params'));
  const missing = input.required.filter(key => !Object.hasOwn(params, key));
  if (missing.length) fail('missing_required_argument', missing);
}

function resultPacket(payload, error = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: error,
    ...(obj(payload) && { structuredContent: payload }) };
}

function validateResultView(params) {
  if (Object.hasOwn(params, 'response_view') && !resultViewSchema.enum.includes(params.response_view)) fail('invalid_response_view', ['response_view']);
}

function parameterFeedback(error, code, action, inputSchema) {
  const field = code.startsWith('invalid_') ? code.slice(8) : '';
  const fields = error.fields || (inputSchema && Object.hasOwn(inputSchema.properties, field) ? [field] : []);
  return {
    ...(fields.length ? { fields } : {}),
    ...error[feedback],
    ...(inputSchema && (code.startsWith('invalid_') || code === 'missing_required_argument')
      ? { action, inputSchema } : {}),
  };
}

// Validate before projecting Hub receipt frames or creating a journal entry.
export function forwardedParameterFailure(action, params, allowsAction) {
  const inputSchema = surfaceDescription(describedByAction.get(action), allowsAction).inputSchema;
  try {
    parameterError(inputSchema, params);
    if (action === 'operation_status') {
      checkArgs(byAction.get(action), params);
      if (params.client_request_id !== undefined && !allowsAction(params.action)) fail('invalid_receipt_reference');
    }
  } catch (error) {
    const code = publicErrorCode(error);
    return resultPacket({ error: code, ...parameterFeedback(error, code, action, inputSchema) }, true);
  }
}

function candidateReferences(code, candidates) {
  if (code !== 'ambiguous_reusable_session' || !Array.isArray(candidates)) return {};
  const fields = byAction.get('submit_task').inputSchema.properties;
  const isReference = (value, field) => typeof value === 'string' && value.trim() !== ''
    && value.length <= fields[field].maxLength && !/[\x00-\x1f\x7f]/.test(value)
    && !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value) && !/^file:/i.test(value);
  return { candidates: candidates.slice(0, 20).filter(candidate => obj(candidate)
    && fields.app.enum.includes(candidate.app)
    && (isWindowlessTask(candidate.app, candidate.window_id) || isReference(candidate.window_id, 'window_id'))
    && isReference(candidate.thread_id, 'thread_id'))
    .map(({ app, window_id, thread_id }) => ({ app, window_id, thread_id })) };
}

const workspaceFileActions = new Set(['list_files', 'read_file', 'grep_files', 'create_file', 'save_file']);
const filePathErrors = new Set(['invalid_path', 'relative_path_required', 'path_not_found']);
function workspaceHint(action, code) {
  if (workspaceFileActions.has(action) && filePathErrors.has(code))
    return { hint: 'Use a path relative to the root returned by list_devices on the target computer. Use / as separator; . selects the root directory.' };
  if (['open_terminal', 'run_command'].includes(action) && ['invalid_cwd', 'invalid_terminal_directory', 'path_not_found'].includes(code))
    return { hint: 'Use an existing target directory inside the authorized terminal scope. Set cwd to . for the paired root.' };
  return {};
}

function safeReceipt(row) {
  const { candidates, ...receipt } = row;
  const code = row.error && publicErrorCode(Error(row.error));
  return { ...receipt, ...(code ? { error: code } : {}), ...candidateReferences(code, candidates),
    ...workspaceHint(row.name, code),
    ...(code === 'native_workspace_untrusted' && { hint: '请在 Devin 编辑器中信任此工作区目录后重试。' }),
    ...(obj(row.result) && row.result.error ? { result: safeReceipt(row.result) } : {}) };
}

function commandSummary(result) {
  return {
    status: result.timed_out ? 'timed_out' : result.exit_code === null ? 'terminated' : 'exited',
    exit_code: result.exit_code, duration_ms: result.duration_ms,
    stdout: { bytes: Buffer.byteLength(result.stdout), truncated: result.stdout_truncated },
    stderr: { bytes: Buffer.byteLength(result.stderr), truncated: result.stderr_truncated },
  };
}

function operationReceipt(row) {
  const receipt = safeReceipt(row);
  const task = receipt.result;
  return { ...receipt, operation_id: receipt.operation_id || receipt.id, state_source: 'operation_receipt', fresh: false,
    ...(receipt.name === 'run_command' && task && { command_summary: commandSummary(task) }),
    ...(task?.task_id ? { result: { ...task, state_source: 'operation_task_snapshot', fresh: false } } : {}),
    ...(receipt.state === 'UNKNOWN' ? { waiting_reason: 'operation_outcome_unconfirmed',
      next_action: task?.task_id ? 'get_task' : 'operation_status' } : {}) };
}

export async function dispatchCompact(access, name, envelope, { signal, authorized = () => true, source = 'mcp', operationOwner, pairedHub, eventCall,
  allowAction = () => true, describedTools = eventCall ? eventToolDefinitions : compactDefinitions, onPreflightRejected } = {}) {
  let def, inputSchema, id, mayHaveReserved = false;
  try {
    const reading = name === 'ra_read';
    if (!reading && name !== 'ra_control') fail('tool_not_found');
    if (reading ? !hasRead(access.scope) : !hasControl(access.scope)) fail('scope_required');
    if (!obj(envelope)) fail('invalid_args');
    const unknown = unexpectedFields(envelope, { action: true, params: true });
    if (unknown.length) fail('invalid_args', undefined, fieldFeedback(unknown, 'arguments'));
    const { action } = envelope;
    if (!Object.hasOwn(envelope, 'action')) fail('missing_required_argument', ['action']);
    const available = action => allowAction(action) && (eventCall || !eventActions.has(action));
    if (reading && action === 'describe') return describeActions(Object.hasOwn(envelope, 'params') ? envelope.params : {},
      describedTools, available);
    const selected = byAction.get(action);
    if (!available(action) || !selected && action !== 'describe') fail('unknown_action', ['action']);
    if (!selected || selected.annotations.readOnlyHint !== reading) {
      const correct_tool = selected?.annotations.readOnlyHint === false ? 'ra_control' : 'ra_read';
      fail('unknown_action', ['action'], { correct_tool, ...(correct_tool === 'ra_control' && !hasControl(access.scope) && { required_scope: 'ra:control' }) });
    }
    def = selected;
    inputSchema = surfaceDescription(describedByAction.get(action), available).inputSchema;
    if (!reading && !Object.hasOwn(envelope, 'params')) fail('missing_required_argument', ['params']);
    const input = Object.hasOwn(envelope, 'params') ? envelope.params : {};
    parameterError(inputSchema, input);
    validateResultView(input);
    const agent = input.response_view === 'agent';
    const params = agent ? agentQueryDefaults(action, input) : input;
    const respond = (payload, error) => resultPacket(agent ? agentResult(action, payload) : payload, error);
    const args = Object.fromEntries(Object.keys(def.inputSchema.properties)
      .filter(key => Object.hasOwn(params, key)).map(key => [key, params[key]]));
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
    const explicit = Object.hasOwn(args, 'operation_id');
    if (!reading && !explicit) args.operation_id = randomUUID();
    checkArgs(def, args);
    const tools = ms ? null : await import('./tools.mjs');
    if (!authorized()) fail('device_pairing_revoked');
    const options = { compact: true, sessionPolicy, continuation: params.continue_task_id, signal, authorized,
      controllerClient: access.client, clientRequestId, source, operationOwner, pairedHub, eventCall, agent };
    if (action === 'operation_status' && clientRequestId !== undefined) {
      if (!available(args.action) || !access.client) fail('invalid_receipt_reference');
      args.operation_id = lookupOperationId(access, args.action, clientRequestId);
      options.receiptAction = args.action;
      delete args.action;
      delete args.client_request_id;
    }
    if (taskActions.has(action)) options.taskRoute = tools.prepareTaskInput(args, options);
    if (!reading) {
      mayHaveReserved = true;
      args.operation_id = id = reserveRequestId(access, action, clientRequestId, args, explicit, options);
    }
    const result = ms ? await pollTask(access, args, ms, signal, authorized)
      : await tools.runTool(access.device, access.scope, action, args, options);
    if (reading) {
      if (action === 'operation_status') return respond(operationReceipt(result));
      if (['get_task', 'read_task_output'].includes(action)) return respond(safeReceipt(result));
      if (action === 'list_tasks') return respond({ ...result, tasks: result.tasks.map(safeReceipt) });
      if (action === 'phone_screenshot' && result.image) {
        const packet = resultPacket({ screen: result.screen });
        packet.content.push({ type: 'image', mimeType: 'image/jpeg', data: result.image });
        return packet;
      }
      return respond(result);
    }
    if (clientRequestId) {
      try { archiveClientRequestBinding(requestBindingPath(access, action, clientRequestId), result); }
      catch (error) { console.error('[ra-mcp] request binding archive', id, error.code || 'archive_failed'); }
    }
    const failed = ['FAILED', 'UNKNOWN', 'BLOCKED'].includes(result.state);
    return respond({ ...operationReceipt(result), operation_id: id }, failed);
  } catch (error) {
    const code = signal?.aborted ? 'request_cancelled' : publicErrorCode(error);
    if (name === 'ra_control' && !mayHaveReserved && !signal?.aborted) onPreflightRejected?.();
    const operationId = id || (code === 'operation_id_conflict' ? error.operationId : undefined);
    const lostBinding = envelope?.action === 'operation_status' && Object.hasOwn(envelope?.params ?? {}, 'client_request_id')
      && code === 'operation_not_found';
    return resultPacket({ error: code, ...(phoneBlockReasons.has(code) ? { state: 'BLOCKED' } : {}),
      ...(lostBinding && { state: 'UNKNOWN', hint: 'No original receipt was found for this connection, action and request ID. This does not establish whether the action ran.' }),
      ...(operationId ? { operation_id: operationId } : {}),
      ...candidateReferences(code, error.candidates),
      ...workspaceHint(def?.name, code),
      ...parameterFeedback(error, code, def?.name, inputSchema) }, true);
  }
}
