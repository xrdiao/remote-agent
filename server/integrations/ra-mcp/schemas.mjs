import path from 'node:path';
import { agentDefinitions, hasTaskAddress, isWindowlessTask, taskAddressCapability, taskAgentIds, taskSendModes, taskTransports } from '../../agents/definitions.mjs';
import { taskStates } from './task-state.mjs';
import { mcpPhoneSchemas, phoneTools, validateMcpPhoneArgs } from '../../phone/agent.mjs';
import { NEW_TASK_APPROVAL_MODES } from '../../agent/new-task-approval.mjs';

export const mcpOperationUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const text=(max=16000)=>({type:'string',minLength:1,maxLength:max});
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });

const mutation={readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true};
const reading={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true};
const tool=(name,description,properties={},annotations=reading)=>({
  name,description,inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false},
  annotations,securitySchemes:[{type:'oauth2',scopes:[annotations.readOnlyHint?'ra:read':'ra:control']}]
});
const file={path:{...text(1024), description:'Path relative to the paired root returned by list_devices on the target computer. Use / as separator and . for the root directory.'}};
const sess={app:{type:'string',enum:taskAgentIds},window_id:text(2048),thread_id:text(256)};
const windowRoutes = taskAgentIds.flatMap(app => taskTransports(agentDefinitions[app].task)
  .filter(route => !route.windowless).map(route => ({ app, ...route })));
const windowedAppIds = [...new Set(windowRoutes.map(route => route.app))];
const unscopedWindowedAppIds = [...new Set(windowRoutes.filter(route => !route.requiresProjectPath).map(route => route.app))];
const headlessAppIds = taskAgentIds.filter(app => isWindowlessTask(app));
const windowSession = { ...sess, app: { ...sess.app, enum: windowedAppIds } };
export const SESSION_PAGE_LIMIT = 150;
const sessionListInput = {
  app: sess.app,
  active_only: { type: 'boolean' },
  workspace: text(2048),
  limit: { type: 'integer', minimum: 1, maximum: SESSION_PAGE_LIMIT },
  cursor: { ...text(75), pattern: '^[1-9][0-9]{0,9}\\.[a-f0-9]{64}$' },
};
const taskListInput = {
  view: { type: 'string', enum: ['full', 'summary'], default: 'full' },
  order: { type: 'string', enum: ['ledger', 'attention'], default: 'ledger', description: 'Attention puts native waiting and active work ahead of unresolved UNKNOWN records. Keep the same order when paging.' },
  include_capacity: { type: 'boolean', default: false, description: 'Include independently observed per-app capacity counts; omit holder diagnostics.' },
  app: sess.app,
  project_path: text(2048),
  state: { type: 'string', enum: [...taskStates] },
  limit: { type: 'integer', minimum: 1, maximum: 100 },
  cursor: { ...text(75), pattern: '^[1-9][0-9]{0,9}\\.[a-f0-9]{64}$' },
};
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const operation={operation_id:{type:'string',pattern:mcpOperationUuid.source}};
export const clientRequestIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,160}$' };
const terminal={terminal_id:text(64)};
const taskOptional=(max=2048)=>({type:'string',minLength:0,maxLength:max});
const taskId={task_id:{type:'string',pattern:mcpOperationUuid.source}};
const when={type:'string',enum:['idle','queue','now']};
const setting={kind:{type:'string',enum:['model','effort','fast','permission']}};
const taskInput={app:sess.app,project_path:text(2048),prompt:{...text(16000),
  description:'This turn’s goal, essential changes and constraints, and delivery or stop condition. A reused thread inherits its context. For a new thread, include any essential context it lacks.'},
  window_id:taskOptional(2048),thread_id:taskOptional(256),
  transport:{...text(60),description:'Explicit native transport from list_app_capabilities; retain window_id for real desktop windows.'},model:taskOptional(180),effort:taskOptional(80),fast:taskOptional(80),new_session:{type:'boolean'},
  approval_mode:{type:'string',enum:NEW_TASK_APPROVAL_MODES},when,...operation};
const newTaskApprovalHelp = 'approval_mode applies only to newly created sessions. New Codex sessions default to approve_for_me when omitted; ask remains an explicit override. Other apps retain native defaults when omitted. The Codex backend must confirm the effective mode (explicit or default) before sending; it does not change the native sandbox or approval policy. Cursor, Devin, OpenCode and transports without native approval-mode confirmation retain native defaults and continue even if an explicit mode cannot be confirmed; approval_initialization reports state=native_default, actual=null and the reason. Check approval_initialization for the actual mode when observable; native_default is not confirmation of the requested mode.';
export const dispatchCapacityHelp = 'Automatic dispatch has a configurable limit per target computer and app (default 3). MCP and Fusion share that app’s capacity across projects. Other apps have independent capacity. Authorized idle-mode automatic tasks start on the same task ID when their app has capacity. Explicit native queue controls keep their native semantics.';
const taskRouteHelp = 'Use window_id with thread_id for a window-addressed transport. If describe requires project_path for the named window, supply it as well. For a windowless transport, use project_path with thread_id and omit window_id. continue_task_id selects an owned task’s session. new_session=true or session_policy=new forces creation. Codex, Devin and Grok (app=cursor) use their backend by default. Use transport for a named backend. The legacy window_id=backend without a thread still forces creation. Automatic native queue requires a matching existing session and native queue-to-turn receipts. Cursor and Devin when=queue uses an existing session and waits in RA until that session can accept an idle submission. Use get_task or operation_status on the original IDs.';
const taskTool=(name,description,properties,required=[],annotations=reading)=>{
  const entry=tool(name,description,properties,annotations);
  entry.inputSchema.required=required;
  return entry;
};

const phoneId={phone_id:{type:'string',pattern:'^[a-f0-9]{8}$'}};
export const phoneDefinitions=[
  tool('list_phones','List paired Android phones with a live owner-granted Armed authorization.'),
  ...phoneTools.map(({name,description,inputSchema,annotations})=>{
    const write=!annotations.readOnlyHint;
    const properties={...phoneId,...inputSchema.properties,...mcpPhoneSchemas[name],...(write?operation:{})};
    if (name==='phone_observe') properties.since={type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER};
    return taskTool(name,description,properties,
      ['phone_id',...inputSchema.required,...(write?['operation_id']:[])],write?mutation:reading);
  }),
  tool('phone_release_lease','Release the current paired controller’s write lease.',{...phoneId,...operation},mutation),
  tool('phone_disarm','Revoke the phone’s Armed session and abort outstanding work.',{...phoneId,...operation},mutation),
];
export const phoneNames=new Set(phoneDefinitions.map(def=>def.name));
export const acceptsClientRequestId = def => !def.annotations.readOnlyHint && !phoneNames.has(def.name);

const diagnosticsRead = taskTool('read_task_diagnostics',
  'Read bounded diagnostic events owned by this paired device. Pass exactly one of task_id or operation_id. No native actions or transcript content.',
  { ...taskId, ...operation });
diagnosticsRead.inputSchema.oneOf = [{ required: ['task_id'] }, { required: ['operation_id'] }];

const subscriptionId = { type: 'string', pattern: '^sub_[a-f0-9]{64}$' };
const pullActions = [
  tool('list_event_subscriptions', 'Recover your live pull subscriptions for this Relay. Latest cursor is a producer position; omit cursor when replaying unacknowledged events.'),
  taskTool('pull_events', 'Read a pull subscription without acknowledging events. Follow its cursor for changes, or omit it to replay unacknowledged events. Set include_continuations=true when recovering to also read the current matching pending continuations. If truncated, reconcile against list_tasks.', {
    id: subscriptionId, cursor: { type: 'string', pattern: '^[0-9]{1,15}$' }, wait_ms: integer(0, 25000),
    limit: { ...integer(1, 100), default: 50 },
    include_continuations: { type: 'boolean', default: false },
  }, ['id']),
  taskTool('update_event_subscription', 'Manage a pull subscription. Subscribe with project_path or task_id; name defaults to task.* (all task event kinds). Use the same selector to renew. Unsubscribe by id. To acknowledge, pass id, event_id and verification from the original event plus your handling evidence.', {
    action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'ack'] },
    name: text(80), project_path: text(1024), task_id: text(128), app: sess.app, ttl_ms: integer(1, 7 * 86400000),
    id: subscriptionId, event_id: text(80),
    verification: {
      type: 'object', additionalProperties: false,
      required: ['name', 'timestamp', 'computer_id', 'project', 'evidence'],
      properties: { name: text(80), timestamp: text(80), computer_id: text(80), project: text(1024),
        task_id: text(128), thread_id: taskOptional(256), native_message_id: text(256), native_turn_id: text(256), evidence: text(512) },
    },
    ...operation,
  }, ['action', 'operation_id'], mutation),
];
pullActions.at(-1).inputSchema.oneOf = [
  { properties: { action: { const: 'subscribe' } }, anyOf: [{ required: ['project_path'] }, { required: ['task_id'] }] },
  { properties: { action: { const: 'unsubscribe' } }, required: ['id'] },
  { properties: { action: { const: 'ack' } }, required: ['id', 'event_id', 'verification'] },
];
export const eventActions = new Set(pullActions.map(def => def.name));

export const definitions=[
  ...pullActions,
  ...phoneDefinitions,
  tool('list_devices','List the paired RA computer represented by this server.'),
  tool('list_agents','Discover native agents available on this paired computer.'),
  taskTool('get_host_resources', 'Read the paired host’s hardware, Agent readiness, dispatch occupancy, and known model and skill catalogs. summary_only omits the catalogs.', { summary_only: { type: 'boolean' } }),
  tool('list_cluster_overview', 'Read a bounded overview of connected, authorized computers. Offline or slow nodes are reported separately.'),
  taskTool('list_sessions','List authorized local RA sessions by recent activity. active_only includes running or waiting sessions; workspace matches a directory and its descendants. Continue with next_cursor and the same filters and limit.',sessionListInput),
  taskTool('read_session','Read session status and bounded native conversation messages in chronological order. For Codex, Cursor, Devin, Claude and Antigravity, use limit (1–30) and next_before as before to page within recent history.',
    {...sess,limit:{type:'integer',minimum:1,maximum:30},before:text(2048)},Object.keys(sess)),
  tool('read_session_summary', 'Read one exact session’s metadata and short excerpts from its latest user and assistant messages. Unobserved metadata is null.', sess),
  taskTool('send_message','Send to an exact native session. Default idle refuses busy; explicitly choose queue or now. Cursor CDP now requires exact same-generation steer proof. Grok ACP supports idle and queue. Claude now requests text-only native priority next on a compatible SDK turn, including a turn owned by this task caller. Read the original operation_status for native_append with same_turn or next_turn and the native result UUID. UNKNOWN preserves the original ID for readback. Devin now may interrupt. Unsupported modes fail. For task events, use submit_task with the same thread_id.',{...sess,message:taskOptional(16000),when,...operation,
    attachments:{type:'array',maxItems:4,items:text(256000),description:'Claude direct send only. Inline PNG/JPEG/GIF/WebP or UTF-8 text data URLs.'},
    file_references:{type:'array',maxItems:8,items:text(1024),description:'Claude direct send only. Relative paths in the bound project, read through native approval.'}}, [...Object.keys(sess),'message','operation_id'],mutation),
  tool('read_session_setting','Read native model/effort/fast candidates and checked values through the phone control path.',{...windowSession,...setting}),
  tool('set_session_setting','Set an exact advertised candidate and read it back. Some transports require an idle session.',{...windowSession,...setting,value:text(180),...operation},mutation),
  tool('list_session_actions','Read the same native session management actions as the phone overview.',sess),
  taskTool('manage_session','Manage a session using its advertised native actions. Close releases runtime resources and preserves history.',{...sess,action:{type:'string',enum:['rename','archive','delete','fork','close']},name:taskOptional(80),up_to_message_id:{type:'string',pattern:mcpOperationUuid.source},...operation},[...Object.keys(sess),'action','operation_id'],mutation),
  tool('read_session_queue','Read the exact session queue. Claude reports the RA next-turn queue.',windowSession),
  taskTool('queue_action','Operate an exact queue item or clear waiting items when advertised. Send follows the delivery mode returned by the queue provider.',{...windowSession,action:{type:'string',enum:['read','edit','send','remove','clear']},queue_id:taskOptional(300),text:taskOptional(16000),...operation},[...Object.keys(sess),'action','operation_id'],mutation),
  diagnosticsRead,
  taskTool('operation_status','Read the original receipt by operation_id, or by action and client_request_id on the original connection and target. Use get_task on the returned task_id for current task state. Recover UNKNOWN on the original IDs.',
    { ...operation, action: text(160), client_request_id: clientRequestIdSchema }),
  tool('list_files','List directory entries, relative to the paired computer root.',file),
  taskTool('read_file','Read a UTF-8 file in the paired root. Line ranges are inclusive and 1-indexed. SHA-256 and size describe the whole file. truncated indicates the selected range exceeded max_bytes. For a repeat read with the same range, if_sha256 omits the text when the whole file still has that hash.',
    { ...file, start_line: integer(1, 2147483647), end_line: integer(1, 2147483647), max_bytes: integer(1, 262144), if_sha256: sha256 }, ['path']),
  taskTool('grep_files','Search UTF-8 files below a relative directory. pattern is literal unless regex=true. glob matches filenames or paths relative to the search directory. Long matched lines return a bounded excerpt around the match, with text_truncated and one-based UTF-16 columns. Skips .git, node_modules and symlinks.',
    { ...file, pattern: text(512), regex: { type: 'boolean' }, glob: text(256), max_matches: integer(1, 200) }, ['path', 'pattern']),
  tool('create_file','Create UTF-8 file without overwriting an existing file.',{...file,content:text(131072),...operation},mutation),
  tool('save_file','Replace existing UTF-8 file only if its SHA-256 matches.',{...file,content:text(131072),
    expected_sha256:{type:'string',pattern:'^[a-f0-9]{64}$'},...operation},mutation),
  tool('list_terminals','List RA terminals belonging to this paired client.'),
  tool('open_terminal','Open an RA terminal in the requested directory; shell commands can access other OS paths.',{cwd:text(1024),...operation},mutation),
  taskTool('run_command','Run a short non-interactive shell command under the same authorization as an RA terminal. Capture stdout and stderr separately (up to 64 KiB each). The receipt includes command_summary with exit or timeout status, duration, and stream sizes. The captured stdout and stderr are in result. Default timeout 15000 ms.',
    { cwd: { ...text(1024), description: 'Existing directory on the target host, absolute within the authorized terminal scope or relative to its paired root. Use . for that root.' },
      command: text(8192), timeout_ms: { ...integer(1, 60000), default: 15000 }, ...operation },
    ['cwd', 'command', 'operation_id'], mutation),
  tool('send_terminal','Submit text to a previously opened RA terminal.',{...terminal,command:text(8192),...operation},mutation),
  taskTool('read_terminal','Read an owned RA terminal. since_seq returns output appended after that sequence; tail_lines limits either the snapshot or the update.',
    { ...terminal, since_seq: integer(0, Number.MAX_SAFE_INTEGER), tail_lines: integer(1, 1000) }, ['terminal_id']),
  tool('close_terminal','Close a previously opened RA terminal.',{...terminal,...operation},mutation),
  taskTool('list_app_capabilities', 'Read native agent readiness and task modes. Select app to probe only that agent. view=detail adds action and transport evidence. include_sessions=true includes authorized session rows. Use list_sessions for a paged directory.',
    { view: { type: 'string', enum: ['summary', 'detail'], default: 'summary' }, app: sess.app,
      include_sessions: { type: 'boolean', default: false } }),
  taskTool('list_task_unknown_sources','Count current UNKNOWN task records owned by this paired device, grouped by app, phase, timing window and reason. Historical records without an origin report legacy. Does not read or mutate native sessions.',{app:sess.app},[]),
  taskTool('get_data_retention_stats','Read current-device hot and archived task counts and local voice runtime status without waking any worker or inspecting native sessions.',{},[]),
  taskTool('list_dispatch_capacity','Read automatic dispatch capacity by app with source, ownership, reason and freshness diagnostics. Malformed journal records are reported separately from dispatch holders.',{app:sess.app},[]),
  taskTool('create_task','Create only. Use start_task on the returned task_id when execution is authorized and ready. ' + taskRouteHelp + ' ' + newTaskApprovalHelp,taskInput,['app','project_path','prompt','operation_id'],mutation),
  taskTool('submit_task','Create and start with a stable client_request_id or operation_id. Correct parameter validation errors returned without an operation receipt using the same ID. Once an operation is bound, keep its original parameters and follow events or read its status on the original ID. Automatic idle dispatch or forced creation waits durably for capacity. For apps with RA idle queue support, queue waits for the same session to become idle. Use send_message for native now where supported and follow its original operation ID. ' + dispatchCapacityHelp + ' ' + taskRouteHelp + ' ' + newTaskApprovalHelp,
    {...taskInput,exclusive_approval:{type:'boolean',description:'For a new idle Codex backend task using ask, reserve RA approval responses and retain its native approval settings while the task is active. The submitting MCP client can answer via approve_task.'}},['app','project_path','prompt','operation_id'],mutation),
  taskTool('start_task','Request execution of the same create-only task using task_id and a stable client_request_id or operation_id. For review_dispatch_capacity, advance independent work and re-evaluate on new capacity evidence. Durably authorized automatic waits start on their own.',{...taskId,...operation},['task_id','operation_id'],mutation),
  taskTool('get_task','Read task state on its original task_id, including read-only archived UNKNOWN. fresh=true and state_observed_at identify a correlated native observation in this read. updated is the ledger write time. For UNKNOWN keep the original IDs. A Codex approval_blocker is diagnostic. Use approve_task only for a verified current pending.id and authorized decision.',taskId,['task_id']),
  taskTool('list_tasks','List owned tasks from the ledger. Prefer view=summary, include_capacity=true and order=attention to resume work; view=full remains the default. Filter by app, project_path or state and follow next_cursor with the same filters, order and limit. Use get_task for native verification.',taskListInput,[]),
  taskTool('reconcile_task','Check native evidence for the original task_id. Preserve proven running or waiting work and record an exact terminal result if available. Otherwise release the occupied seat as UNKNOWN. Does not submit, retry, or cancel native work.',{...taskId,...operation},['task_id','operation_id'],{ ...mutation, destructiveHint: false, idempotentHint: true }),
  taskTool('read_task_output','Read the bounded task ledger progress and output snapshot. if_version omits unchanged text; state and errors are still returned. Use read_session to inspect available native evidence.',{...taskId,if_version:sha256},['task_id']),
  taskTool('cancel_task','Cancel a queued task or request a native agent abort. For UNKNOWN, settle on the original ID when native evidence proves no submission or an exact terminal turn. Unresolved UNKNOWN is kept without retrying or aborting.',{...taskId,...operation},['task_id','operation_id'],mutation),
  taskTool('approve_task','Answer a native question or permission request through the native app. Codex backend once confirms a command decision when the native server resolves that request. Unconfirmed decisions retain the original request and may be reconciled by native evidence. Codex backend file decisions apply to one request. Extra permissions use the native turn scope shown by grantScope. Reject can cancel the turn. Never resend the same request.',{...taskId,kind:{type:'string',enum:['permission','question']},
    request_id:text(140),decision:{type:'string',enum:['once','reject']},answers_json:taskOptional(3200),...operation},
    ['task_id','kind','request_id','operation_id'],mutation),
  taskTool('retry_task','After verifying a FAILED or CANCELLED outcome and deciding on an authorized new attempt, clone the task. The new task requires start_task. For UNKNOWN use get_task or operation_status with the original IDs only.',{...taskId,...operation},['task_id','operation_id'],mutation),

];
const receiptSchema = definitions.find(def => def.name === 'operation_status').inputSchema;
receiptSchema.properties.action.enum = definitions.filter(acceptsClientRequestId).map(def => def.name);
receiptSchema.oneOf = [
  { required: ['operation_id'], not: { required: ['client_request_id'] } },
  { required: ['action', 'client_request_id'], not: { required: ['operation_id'] } },
];
const addressedCapabilities = {
  read_session_setting: 'readSettings', set_session_setting: 'updateSettings',
  read_session_queue: 'nativeQueue', queue_action: 'nativeQueue',
};
const threadActions = new Set(['read_session', 'read_session_summary', 'send_message', 'list_session_actions', 'manage_session',
  ...Object.keys(addressedCapabilities)]);
export const usesSessionAddress = name => threadActions.has(name);
const windowlessRoute = app => taskTransports(agentDefinitions[app]?.task).find(route => route.windowless);
const windowlessAliases = app => ['', ...Object.values(agentDefinitions[app]?.fusion?.routes || {})
  .filter(route => route.transport === windowlessRoute(app)?.transportId).map(route => route.windowId)];

export function sessionAddress(args) {
  const route = windowlessRoute(args.app);
  const alias = route && (windowlessAliases(args.app).includes(args.window_id ?? '')
    || route.projectAddressedUi && path.isAbsolute(args.window_id ?? ''));
  return { windowId: alias ? undefined : args.window_id,
    projectAlias: alias && path.isAbsolute(args.window_id ?? '') ? args.window_id : undefined };
}
for (const { name, inputSchema } of definitions) {
  if (!threadActions.has(name)) continue;
  const capability = addressedCapabilities[name];
  const windowless = headlessAppIds.filter(app => !capability || agentDefinitions[app].task.capabilities[capability]
    || capability === 'nativeQueue' && agentDefinitions[app].task.capabilities.raQueue);
  inputSchema.required = inputSchema.required.filter(key => key !== 'window_id');
  inputSchema.properties = { ...inputSchema.properties, window_id: taskOptional(2048), app: { ...sess.app,
    enum: taskAgentIds.filter(app => windowedAppIds.includes(app) || windowless.includes(app)) }, project_path: text(2048) };
  inputSchema.oneOf = [
    { properties: { app: { enum: unscopedWindowedAppIds }, window_id: { minLength: 1 } }, required: ['window_id'] },
    ...windowRoutes.filter(route => route.requiresProjectPath).map(({ app, windowId }) => ({
      properties: { app: { enum: [app] }, window_id: { enum: [windowId] },
        ...(name === 'send_message' ? { when: { enum: taskSendModes(app, windowId) } } : {}) },
      required: ['window_id', 'project_path'],
    })),
    ...windowless.map(app => ({
      properties: { app: { enum: [app] }, window_id: windowlessRoute(app).projectAddressedUi
        ? { anyOf: [{ enum: windowlessAliases(app) }, { pattern: '^(?:/|[a-zA-Z]:[\\\\/]|\\\\)' }] }
        : { enum: windowlessAliases(app) },
      ...(name === 'send_message' ? { when: { enum: taskSendModes(app) } } : {}) },
      required: ['project_path'],
    })),
  ];
}

export function checkArgs(def,args) {
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('invalid_args');
  if(Object.keys(args).some(k=>!Object.hasOwn(def.inputSchema.properties,k)))throw Error('invalid_args');
  if (def.name === 'operation_status' && (args.operation_id !== undefined ? args.client_request_id !== undefined
    : args.action === undefined || args.client_request_id === undefined)) throw Error('invalid_receipt_reference');
  for(const [name,schema] of Object.entries(def.inputSchema.properties)){
    const value=args[name];
    if(value===undefined&&!def.inputSchema.required.includes(name))continue;
    if (phoneNames.has(def.name) && (schema.type === 'array' || schema.type === 'object')) continue;
    if (schema.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_'+name);
      continue;
    }
    if (schema.type === 'array') {
      if (!agentDefinitions[args.app]?.task?.imageOnlyInput || !Array.isArray(value) || value.length > schema.maxItems
          || value.some(item => typeof item !== 'string' || !item.length || item.length > schema.items.maxLength || item.includes('\0')))
        throw Error('invalid_'+name);
      continue;
    }
    if (schema.type === 'boolean') {
      if (typeof value !== 'boolean') throw Error('invalid_'+name);
      continue;
    }
    if (schema.type === 'integer') {
      if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) throw Error('invalid_'+name);
      continue;
    }
    if(typeof value!=='string'||value.length<(schema.minLength||0)||value.length>(schema.maxLength||1e7)
      ||value.includes('\0')||schema.pattern&&!new RegExp(schema.pattern).test(value)
      ||schema.enum&&!schema.enum.includes(value))throw Error('invalid_'+name);
  }
  if (def.name === 'queue_action' && args.action !== 'clear' && !args.queue_id) throw Error('invalid_queue_id');
  if (def.name === 'read_task_diagnostics' && Boolean(args.task_id) === Boolean(args.operation_id))
    throw Error('invalid_diagnostic_selector');
  if (def.name === 'send_message' && !agentDefinitions[args.app]?.task?.imageOnlyInput && !args.message.trim()) throw Error('invalid_message');
  if (threadActions.has(def.name)) {
    const { windowId } = sessionAddress(args);
    if (isWindowlessTask(args.app, windowId)) {
      if (!args.project_path) throw Error('invalid_project_path');
    } else {
      if (!windowId) throw Error('invalid_window_id');
      if (taskAddressCapability(args.app, windowId, 'requiresProjectPath') && !args.project_path) throw Error('invalid_project_path');
    }
    if (!hasTaskAddress(args.app, windowId, args.thread_id)) throw Error('invalid_window_id');
    if (args.when && !taskSendModes(args.app, windowId).includes(args.when)) throw Error('native_operation_unsupported');
  }
  if (def.name === 'read_file' && args.end_line !== undefined && args.end_line < (args.start_line ?? 1))
    throw Error('invalid_end_line');
  if (phoneNames.has(def.name)) validateMcpPhoneArgs(def.name,args);
}
