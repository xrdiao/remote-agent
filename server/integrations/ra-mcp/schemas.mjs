import { observeFields, actFields, validateSteps } from '../../visual/computer-contract.mjs';
import { FUSION_STATUS_WAIT_MS, workerPlacement, workerPeerGrants } from '../../fusion/contract.mjs';
import path from 'node:path';
import { timing } from '../../task-timing.mjs';
import { commandTimeout } from './command-timeout.mjs';
import { agentDefinitions, hasTaskAddress, isWindowlessTask, taskAddressCapability, taskAgentIds, taskSendModes, taskTransports } from '../../agents/definitions.mjs';
import { taskStates } from '../../core/protocol.mjs';
import { mcpPhoneSchemas, phoneTools, validateMcpPhoneArgs } from '../../phone/agent.mjs';
import { NEW_TASK_APPROVAL_MODES } from '../../agent/new-task-approval.mjs';
import { workerNativeActions } from '../../hub/action-registry.mjs';

export const mcpOperationUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const text=(max=16000)=>({type:'string',minLength:1,maxLength:max});
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });

export const observationWait = { ...integer(0, timing('task_long_poll')), default: 0 };

const mutation={readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true};
const reading={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true};
const tool=(name,description,properties={},annotations=reading)=>({
  name,description,inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false},
  annotations,securitySchemes:[{type:'oauth2',scopes:[annotations.readOnlyHint?'ra:read':'ra:control']}]
});
const actionPolicies = new WeakMap();
const emptyPolicy = Object.freeze({});
function withPolicy(definition, policy) {
  actionPolicies.set(definition, Object.freeze(policy));
  return definition;
}
const file={path:{...text(1024), description:'Authorized absolute path or path relative to the target paired root from list_devices. Use . for the root directory.'}};
const sess={app:{type:'string',enum:taskAgentIds},window_id:text(2048),thread_id:text(256)};
const windowRoutes = taskAgentIds.flatMap(app => taskTransports(agentDefinitions[app].task)
  .filter(route => !route.windowless).map(route => ({ app, ...route })));
const windowedAppIds = [...new Set(windowRoutes.map(route => route.app))];
const unscopedWindowedAppIds = [...new Set(windowRoutes.filter(route => !route.requiresProjectPath).map(route => route.app))];
const headlessAppIds = taskAgentIds.filter(app => isWindowlessTask(app));
const windowSession = { ...sess, app: { ...sess.app, enum: windowedAppIds } };
export const DEFAULT_LIST_PAGE_SIZE = 10;
const SESSION_PAGE_LIMIT = 150;
const sessionListInput = {
  app: sess.app,
  active_only: { type: 'boolean' },
  detail: { type: 'boolean', default: false },
  workspace: { ...text(2048), description: 'Filter sessions by workspace. Task listings use project_path and may specify project_match.' },
  limit: { ...integer(1, SESSION_PAGE_LIMIT), default: DEFAULT_LIST_PAGE_SIZE },
  cursor: { ...text(75), pattern: '^[1-9][0-9]{0,9}\\.[a-f0-9]{64}$' },
};
export const detail = { type: 'boolean', default: false, description: 'Include detailed evidence.' };
const projectMatch = { type: 'string', enum: ['workspace', 'directory'], default: 'workspace',
  description: 'workspace groups a Git checkout; directory matches only the exact authorized directory.' };
const versionCondition = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Version from the previous equivalent read. Unchanged results omit repeated fields.' };
const taskListInput = {
  if_version: versionCondition,
  detail,
  order: { type: 'string', enum: ['ledger', 'attention'], default: 'attention', description: 'Attention shows current work and skips historical UNKNOWN tasks. Use state=UNKNOWN or ledger order to review history. Keep the same order when paging.' },
  app: sess.app,
  project_path: text(2048), project_match: projectMatch,
  include_capacity: { type: 'boolean', description: 'Include dispatch slots. Defaults to true when app is supplied.' },
  state: { type: 'string', enum: [...taskStates] },
  limit: { ...integer(1, 100), default: DEFAULT_LIST_PAGE_SIZE },
  cursor: { ...text(75), pattern: '^[1-9][0-9]{0,9}\\.[a-f0-9]{64}$' },
};
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const feedbackSearch = {
  query: text(180), disposition: { type: 'string', enum: ['pending', 'candidate', 'explained', 'duplicate', 'blocked'] },
  limit: integer(1, 25), cursor: { ...text(64), pattern: '^[0-9]{1,15}:[0-9a-f-]{36}$' },
};
const operation={operation_id:{type:'string',pattern:mcpOperationUuid.source}};
const routeTicket = { ...text(12000), pattern: '^[A-Za-z0-9_-]+$' };
export const clientRequestIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,160}$',
  description: 'Caller-chosen stable ID for this request. Reuse that ID to recover the same operation.' };
const terminal={terminal_id:text(64)};
const taskOptional=(max=2048)=>({type:'string',minLength:0,maxLength:max});
const taskId={task_id:{type:'string',pattern:mcpOperationUuid.source}};
const when={type:'string',enum:['idle','queue','now']};
const setting={kind:{type:'string',enum:['model','effort','fast','permission']}};
const taskInput={app:sess.app,project_path:text(2048),prompt:{...text(16000),
  description:'This turn’s goal, essential changes and constraints, and delivery or stop condition. A reused thread inherits its context. For a new thread, include any essential context it lacks.'},
  window_id:taskOptional(2048),thread_id:taskOptional(256),
  transport:{...text(60),description:'Explicit native transport from list_app_capabilities; retain window_id for real desktop windows.'},model:taskOptional(180),effort:taskOptional(80),fast:taskOptional(80),new_session:{type:'boolean'},
  approval_mode:{type:'string',enum:NEW_TASK_APPROVAL_MODES,description:
    'Controls approval on a new session. Codex supports ask and approve_for_me (default). Claude supports ask and accept_edits_in_project; the latter requires session_policy=new, and covers ordinary Write or Edit inside the project. Other apps retain native behavior when omitted. Explicit unsupported modes are rejected.'},when,...operation};
const newTaskApprovalHelp = 'For approval_mode by app, see list_app_capabilities.';
const taskRouteHelp = 'Use window_id with thread_id for a window-addressed transport. If describe requires project_path for the named window, supply it as well. For a windowless transport, use project_path with thread_id and omit window_id. continue_task_id selects an owned task’s session. session_policy=new forces creation. Codex, Devin and Grok (app=cursor) use their backend by default. Use transport for a named backend. The legacy window_id=backend without a thread still forces creation. Automatic native queue requires a matching existing session and native queue-to-turn receipts. Cursor and Devin when=queue uses an existing session and waits in RD until that session can accept an idle submission. Use get_task or operation_status on the original IDs.';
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
export const acceptsClientRequestId = def => !def.annotations.readOnlyHint;

const diagnosticsRead = withPolicy(taskTool('read_task_diagnostics',
  'Read bounded diagnostic events owned by this paired device. Pass exactly one of task_id or operation_id. No native actions or transcript content.',
  { ...taskId, ...operation }), { internal: true });
diagnosticsRead.inputSchema.oneOf = [{ required: ['task_id'] }, { required: ['operation_id'] }];

const subscriptionId = { type: 'string', pattern: '^sub_[a-f0-9]{64}$' };
const pullActions = [
  tool('list_event_subscriptions', 'Recover your live pull subscriptions for this Relay. Latest cursor is a producer position; omit cursor when replaying unacknowledged events.'),
  taskTool('pull_events', 'Read a pull subscription without acknowledging events. Follow its cursor for changes, or omit it to replay unacknowledged events. Set include_continuations=true when recovering to also read the current matching pending continuations. If truncated, reconcile against list_tasks.', {
    id: subscriptionId, cursor: { type: 'string', pattern: '^[0-9]{1,15}$' }, wait_ms: integer(0, 25000),
    limit: { ...integer(1, 100), default: 50 },
    include_continuations: { type: 'boolean', default: false },
  }, ['id']),
  taskTool('update_event_subscription', 'Subscribe or renew by project_path or task_id. Use op (legacy alias: action). replay is retained by default, or use from_now. To ACK a handled event, pass id, event_id and verification with its ack_ref and your handling evidence. Unsubscribe by id.', {
    action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'ack'] },
    name: text(80), project_path: text(1024), project_match: projectMatch, task_id: text(128), app: sess.app, ttl_ms: integer(1, 7 * 86400000),
    replay: { type: 'string', enum: ['retained', 'from_now'], default: 'retained' },
    id: subscriptionId, event_id: text(80),
    verification: {
      type: 'object', additionalProperties: false, required: ['ack_ref', 'evidence'],
      properties: { ack_ref: { type: 'string', pattern: '^[a-f0-9]{32}$' }, evidence: text(512) },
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
  withPolicy(taskTool('computer_observe', 'Get desktop JPEG and view_id. For Canvas use image=true, or image=base64 if your client drops attachments. view=active crops to the foreground window. windows=true lists visible windows for focus_window. image=auto prefers accessible controls and falls back to JPEG. elements=true includes controls. image=false skips JPEG. wait_for matches a visible name. Requires control except view=status, which also discovers local realtime control for authorized agents. if_frame suppresses unchanged images.', observeFields), { observe:true }),
  taskTool('computer_act', 'Apply 1–16 steps to the observed desktop and return a fresh image. Use view_id from computer_observe and optional if_frame for a strict visual match. Use image pixels, activate(ref), activate(name,role?,timeout_ms?) or fill(ref,text) / fill(name,text,role?,timeout_ms?) to replace and verify an editable field. fill(text) alone requires one editable field in an uncropped active window. Use a wait_window step with title for a dialog or a focus_window step with ref from screen.windows to switch. Then use names or keys, never old coordinates or refs. End with wait_closed after a key/activate/click to verify the window closed. type(text) inserts at focus. Check text_verified. Use key for shortcuts or Enter, hold(key,duration_ms) for timed simultaneous keys like up+right. sent_unverified only confirms key dispatch. Named targets must be unique and resolve at the step. image=auto prefers controls. wait_for waits for a control name, wait_ms alone for visual change. Max 5 seconds of waits, holds and drags, 2048 text characters. Retry only with the original request ID.', {...actFields,...operation}, ['view_id','steps','operation_id'],mutation),
  ...phoneDefinitions,
  withPolicy(tool('list_devices','List the paired RD computer represented by this server.'), { host: true }),
  withPolicy(taskTool('list_nodes', 'Discover this computer and currently authorized Hub nodes. Use dispatchable=true to request confirmed free executors. verified_only=true requires recent successful inference and free slots. model requires the exact native model ID.',
    workerNativeActions[0].inputSchema.properties, []), { linuxLite: true }),
  withPolicy(tool('list_agents','Discover native agents available on this paired computer.'), { internal: true }),
  withPolicy(taskTool('get_host_resources', 'Read host hardware, ready Agents and local ordinary, Fusion main and Worker activity. Historical task occupancy is evidence to verify. Set detail=true for installed models and skills. Optional model focuses recent_inference on matching evidence. view=resources for hardware only, occupancy for seat sources by app. Only model confirms an actual ID, requested_model alone is unverified.', { detail, model:text(180), view:{type:'string',enum:['resources','occupancy']} }), { linuxLite: true, observe: true, projection: 'hostResources' }),
  withPolicy(taskTool('list_cluster_overview', 'Collect cross-node resource diagnostics with explicit live probes. Use list_nodes for target selection and get_host_resources for one computer.', { detail }), { linuxLite: true, observe: true }),
  withPolicy(taskTool('fusion_status', 'Discover Fusion controllers and workbenches, or select a work item by work_id. The Hub routes indexed IDs and requires target when no route is known. Use wait_ms to wait for delivery or a blocker. With work_id, status follows the work and run_status names the workspace state. For awaiting_delivery, inspect works[0].main_result before continuing. detail=true for full evidence.',
    { run_id: operation.operation_id, project_path: text(1024), work_id: operation.operation_id, detail,
      wait_ms: integer(0, FUSION_STATUS_WAIT_MS) }), { observe: true }),
  taskTool('fusion_submit', 'Submit a prompt to Fusion. Supply project_path to find or create a workbench, run_id to use its main session, or work_id to continue the same work. The receipt links to fusion_status for results.', {
    run_id: operation.operation_id, work_id: operation.operation_id, project_path: text(1024),
    prompt: text(), title: text(80), app: { ...text(50), description: 'Require this main controller. Omit to resume a matching bound session or automatically select a ready controller with matching settings.' },
    preferred_app: { ...text(50), description: 'Soft controller preference without app. A matching bound session takes precedence.' },
    model: text(180), effort: text(60),
    session_policy: { type: 'string', enum: ['reuse', 'new'] }, approval_mode: { type: 'string', enum: NEW_TASK_APPROVAL_MODES },
    peer_computers: { type: 'object', description: 'On new work only, authorize local Workers for specific paired computer IDs. Values are read or write.',
      additionalProperties: { type: 'string', enum: ['read', 'write'] } },
    worker_targets: { type: 'object', description: 'Explicit Worker placements. Scoped execution is the default. mode=core authorizes a normal task with the native app’s permissions for this work.',
      additionalProperties: { ...workerPlacement, properties: { ...workerPlacement.properties, mode: { type: 'string', enum: ['scoped','core'] } } } },
    batch: { type: 'object', description: 'Optional independent tasks. Each can select its own Worker app, model and effort. Omitted execution inherits the selected Worker or main execution. Fusion wakes the main Agent for verification.',
      additionalProperties: false, required: ['tasks'], properties: { tasks: { type: 'array', minItems: 1, maxItems: 24,
        items: { type: 'object', required: ['goal'], properties: { goal: text(), scope: { type: 'array', items: text(1024) },
          workerId: text(160), target: { anyOf: [text(50), workerPlacement] }, access: { type: 'string', enum: ['read', 'write'] },
          peerGrants: workerPeerGrants,
          execution: { type: 'object', properties: { app: text(50), model: text(180), effort: text(60) } } } } } } },
    ...operation,
  }, ['prompt', 'operation_id'], mutation),
  taskTool('fusion_update', 'Stop, resume, reconcile or answer. Use op; action is an alias. Stop/resume accept optional work_id and task_id. Reconcile accepts optional work_id to check existing attempts without resubmission. text applies to answer only. For questions and approvals follow fusion_status attention next_call after obtaining the user decision.', {
    run_id: operation.operation_id, work_id: operation.operation_id, task_id: text(160),
    op: { type: 'string', enum: ['stop', 'resume', 'reconcile', 'answer'] },
    action: { type: 'string', enum: ['stop', 'resume', 'reconcile', 'answer'], description: 'Compatibility alias for op.' },
    question_id: operation.operation_id, plan_id: operation.operation_id, attempt_id: operation.operation_id,
    response_id: text(32),
    answers: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'array', maxItems: 64, items: { ...text(), minLength: 0 } }, description: 'One list of answers per requested field, in order.' },
    text: { ...text(), description: 'Answer text; omit for stop, resume and reconcile.' }, decision: { type: 'string', enum: ['confirm', 'revise', 'reject'] },
    native_action: { type: 'object', description: 'Compatibility payload for older next_call responses.' }, ...operation,
  }, ['run_id', 'operation_id'], mutation),
  withPolicy(taskTool('list_sessions','List authorized local sessions by recent activity, 10 per page by default. active_only includes running or waiting sessions. Use next_cursor with the same filters and limit.',sessionListInput), { projection: 'sessionPage' }),
  withPolicy(taskTool('read_session','Read session status and bounded native conversation messages in chronological order. Choose view=history, summary, settings, queue or actions. For view=settings, kind is required: model, effort, fast or permission. Use returned native values, not display labels. Only view=history accepts limit and before. Use next_before as before. Empty placeholders and RD dispatch instructions are hidden unless detail=true.',
    {...sess,detail,summary:{type:'boolean',default:false},view:{type:'string',enum:['history','summary','settings','queue','actions'],default:'history'},...setting,if_version:versionCondition,limit:{type:'integer',minimum:1,maximum:30,description:'History view only. Maximum messages on this page.'},before:{...text(2048),description:'History view only. Pass the previous next_before cursor.'}},Object.keys(sess)), { session: true, inferWindow: true, projection: 'session', versioned: true, observe: true }),
  withPolicy(taskTool('send_message','Send to an exact native session. Default idle refuses busy; explicitly choose queue or now. Grok Build supports idle and queue. Claude now requests text-only native priority next on a compatible SDK turn, including a turn owned by this task caller. Read the original operation_status for native_append with same_turn or next_turn and the native result UUID. UNKNOWN preserves the original ID for readback. Devin now may interrupt. Unsupported modes fail. For task events, use submit_task with the same thread_id.',{...sess,message:taskOptional(16000),when,...operation,
    attachments:{type:'array',maxItems:4,items:text(256000),description:'Claude direct send only. Inline PNG/JPEG/GIF/WebP or UTF-8 text data URLs.'},
    file_references:{type:'array',maxItems:8,items:text(1024),description:'Claude direct send only. Relative paths in the bound project, read through native approval.'}}, [...Object.keys(sess),'message','operation_id'],mutation), { session: true }),
  withPolicy(tool('read_session_setting','Read native model/effort/fast candidates and checked values through the phone control path.',{...windowSession,...setting}), { internal: true, session: true, capability: 'readSettings' }),
  withPolicy(tool('set_session_setting','Use session_id and an exact value from read_session(view=settings) to set a native option and read it back. Some transports require an idle session.',{...windowSession,...setting,value:text(180),...operation},mutation), { session: true, inferWindow: true, capability: 'updateSettings', receipt: 'settings' }),
  withPolicy(tool('list_session_actions','Discover supported operations for an exact session, including action availability.',sess), { internal: true, session: true }),
  withPolicy(taskTool('manage_session','Use session_id with an action advertised by read_session(view=actions). Close releases runtime resources and preserves history.',{...sess,action:{type:'string',enum:['rename','archive','delete','fork','close']},name:taskOptional(80),up_to_message_id:{type:'string',pattern:mcpOperationUuid.source},...operation},[...Object.keys(sess),'action','operation_id'],mutation), { session: true }),
  withPolicy(tool('read_session_queue','Read the exact session queue. Claude reports the RD next-turn queue.',windowSession), { internal: true, session: true, capability: 'nativeQueue' }),
  withPolicy(taskTool('queue_action','Use session_id and a queue_id from read_session(view=queue), or clear waiting items when advertised. Send follows the delivery mode returned by the queue provider.',{...windowSession,action:{type:'string',enum:['edit','send','remove','clear']},queue_id:taskOptional(300),text:taskOptional(16000),...operation},[...Object.keys(sess),'action','operation_id'],mutation), { session: true, capability: 'nativeQueue' }),
  diagnosticsRead,
  taskTool('gate_create','Pause orchestration on exactly one task_id or work_id pending a decision. The coordinator answers unless requires_human is true. A gate never grants native permissions.',
    {...taskId, work_id:taskId.task_id, question:text(1500), options:{type:'array',minItems:1,maxItems:12,items:text(100)},
      requires_human:{type:'boolean',default:false},...operation},['question','operation_id'],mutation),
  taskTool('gate_resolve','Record the first answer for this gate. If options are present, copy the chosen text. A conflicting later answer returns answer_conflict. Human gates require the authenticated paired operator.',
    {gate_id:taskId.task_id, answer:text(2000),...operation},['gate_id','answer','operation_id'],mutation),
  taskTool('gate_status','Read a gate by gate_id or the latest gate for one task_id or work_id. Pending gates hold new dispatch without altering native evidence.',
    {gate_id:taskId.task_id, ...taskId, work_id:taskId.task_id}),
  withPolicy(taskTool('operation_status','Read the original receipt by operation_id, or by action and client_request_id on the original connection and target. Direct OAuth controllers can issue a read-only receipt ticket before a write with issue_receipt_ticket:true and the original action and client_request_id. Redeem with receipt_ticket on this computer over an authorized route. A ticket reads the stored receipt. For in-progress receipts, follow next_call to wait for the next change.',
    { ...operation, action: text(160), client_request_id: clientRequestIdSchema, detail, if_version: versionCondition, wait_ms: observationWait,
      issue_receipt_ticket: { type: 'boolean', description: 'Set true on the destination’s direct OAuth connection before sending the write.' },
      issue_cancel_ticket: { type: 'boolean', description: 'Set true on the destination’s direct OAuth connection with action=cancel_task, task_id and the intended cancellation client_request_id.' },
      ...taskId,
      prepare_write: { type: 'object', description: 'Parameters of a write to pre-authorize on this direct target. Supply action and its original client_request_id separately.' },
      receipt_ticket: { ...routeTicket, description: 'Private ticket for this original operation. Use without other receipt selectors.' },
      receipt_request: { type: 'object', description: 'Original submit parameters for an automatic recovery check. Requires its prepared receipt ticket.' } }), { linuxLite: true, observe: true, longPoll: true, versioned: true }),
  withPolicy(taskTool('list_files', 'List an authorized directory in name order, 128 entries by default. Use limit (1–512) and pass next_cursor as cursor with the same path to continue.', {
    ...file, limit: { ...integer(1, 512), default: 128 },
    cursor: { ...text(1024), description: 'The next_cursor from the preceding page of this directory.' },
  }, ['path']), { host: true, workspaceFile: true }),
  withPolicy(taskTool('read_file','Read a UTF-8 file in the paired root. Line ranges are inclusive and 1-indexed. SHA-256 and size describe the whole file. truncated indicates the selected range exceeded max_bytes. For a repeat read with the same range, if_sha256 omits the text when the whole file still has that hash.',
    { ...file, start_line: integer(1, 2147483647), end_line: integer(1, 2147483647), max_bytes: integer(1, 262144), if_sha256: sha256 }, ['path']), { host: true, workspaceFile: true }),
  withPolicy(taskTool('grep_files','Search UTF-8 files below an authorized directory. pattern is literal unless regex=true. glob matches filenames or paths relative to the search directory. exclude_glob excludes matching files or whole directories. Skips symlinks, known binary extensions and build, dependency and artifact directories by default. Long matching lines return bounded excerpts and one-based UTF-16 columns.',
    { ...file, pattern: text(512), regex: { type: 'boolean' }, glob: text(256), exclude_glob: text(256), max_matches: integer(1, 200) }, ['path', 'pattern']), { host: true, workspaceFile: true }),
  withPolicy(taskTool('create_file','Create a UTF-8 file exclusively. Set create_parents=true to create missing parent directories inside the paired root.',
    {...file,content:text(131072),create_parents:{type:'boolean',default:false},...operation},['path','content','operation_id'],mutation), { host: true, workspaceFile: true }),
  taskTool('lease_file','Acquire an advisory lease for a file in the target project. Continue to use expected_sha256 for save_file and patch_file. Recover the lease receipt on this target with operation_status.',
    {project_path:text(1024),path:text(1024),ttl_ms:{...integer(1000,3600000),default:120000},...operation},
    ['project_path','path','operation_id'],{...mutation,destructiveHint:false,idempotentHint:true}),
  taskTool('release_file','Release your lease by lease_id. Optionally verify both original project_path and path.',
    {project_path:text(1024),path:text(1024),lease_id:operation.operation_id,...operation},
    ['lease_id','operation_id'],{...mutation,destructiveHint:false,idempotentHint:true}),
  withPolicy(tool('save_file','Replace existing UTF-8 file only if its SHA-256 matches.',{...file,content:text(131072),
    expected_sha256:{type:'string',pattern:'^[a-f0-9]{64}$'},...operation},mutation), { host: true, workspaceFile: true }),
  withPolicy(tool('patch_file','Replace one exact text occurrence in an existing UTF-8 file up to 8 MiB. Read the relevant lines with read_file and pass its whole-file SHA-256. old_text must appear exactly once, including whitespace and line endings. Pass an empty new_text to delete the match.', {
    ...file, old_text: text(131072), new_text: taskOptional(131072), expected_sha256: sha256, ...operation,
  },mutation), { host: true, workspaceFile: true }),
  withPolicy(taskTool('transfer_file','Copy a binary file through the existing authorized Hub connection. Call on the receiving Relay. Supply source_computer_id, source_path and destination_path. New files create missing destination parents unless create_parents=false. For replacement, expected_sha256 is the SHA-256 of the current destination file. The source digest is verified separately. Check progress with operation_status.',
    { source_computer_id: { type: 'string', pattern: '^[a-f0-9]{16}$' },
      source_path: text(2048), destination_path: text(2048), create_parents: {type:'boolean',default:true}, expected_sha256: { ...sha256,
        description: 'SHA-256 of the current destination file for conditional replacement. Omit for a new destination. The transfer separately verifies the source digest.' }, ...operation },
    ['source_computer_id', 'source_path', 'destination_path', 'operation_id'], mutation), { host: true, transfer: true, transferIdentity: true }),
  withPolicy(taskTool('manage_transfer','Resume or cancel the original receive operation using its returned operation_id as transfer_id. Resuming reuses verified progress.',
    { transfer_id: operation.operation_id, action: { type: 'string', enum: ['resume', 'cancel'] }, ...operation },
    ['transfer_id', 'action', 'operation_id'], mutation), { host: true, transfer: true, routedWriteOrder: 4 }),
  tool('list_terminals','List RD terminals belonging to this paired client.'),
  tool('open_terminal','Open an RD terminal in the requested directory; shell commands can access other OS paths.',{cwd:text(1024),...operation},mutation),
  taskTool('feedback', 'Describe a real RD defect, friction, redundancy or missing capability encountered during your work. RD attaches recent operation references and the running build. Optional, continue your original work after reporting.',
    { ...operation, description: text(2000) }, ['description', 'operation_id'], mutation),
  taskTool('get_feedback_batch', 'Designated Work maintainer only. Inspect the queue (default status) or search reports (history). Follow next_call to page without a request ID. Reporters use operation_status with their own feedback receipt.',
    { op: { type: 'string', enum: ['status', 'history'], default: 'status' }, ...feedbackSearch }),
  taskTool('feedback_batch', 'Designated Work maintainer only. Use read to mark the batch opened, complete with its results, or flush to emit feedback.batch_ready early. For status and history use ra_read get_feedback_batch. Legacy write receipts remain valid.',
    { ...operation, op: { type: 'string', enum: ['status', 'history', 'read', 'complete', 'flush'] }, batch_id: operation.operation_id,
      ...feedbackSearch,
      results: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', additionalProperties: false,
        required: ['id', 'disposition', 'summary'], properties: { id: operation.operation_id,
          disposition: { type: 'string', enum: ['candidate', 'explained', 'duplicate', 'blocked'] }, summary: text(1200) } } } },
    ['op', 'operation_id'], mutation),
  withPolicy(taskTool('run_command','Run a short non-interactive shell command with cwd inside the authorized terminal scope. Commands run with the host account’s OS permissions. Capture stdout and stderr separately (up to 64 KiB each). The result tracks the shell exit code or signal. Detached child processes and application artifacts have their own lifecycle. Set timeout_ms to 1–60000 ms (default 15000); on timeout RD attempts to stop the shell process tree. Use open_terminal for longer commands and read_terminal for progress.',
    { cwd: { ...text(1024), description: 'Existing directory on the target host, absolute within the authorized terminal scope or relative to its paired root. Use . for that root.' },
      command: text(8192), timeout_ms: commandTimeout, ...operation },
    ['cwd', 'command', 'operation_id'], mutation), { host: true, receipt: 'process' }),
  tool('send_terminal','Submit text to a previously opened RD terminal.',{...terminal,command:text(8192),...operation},mutation),
  taskTool('read_terminal','Read an owned RD terminal. since_seq returns output appended after that sequence; tail_lines limits either the snapshot or the update.',
    { ...terminal, since_seq: integer(0, Number.MAX_SAFE_INTEGER), tail_lines: integer(1, 1000) }, ['terminal_id']),
  tool('close_terminal','Close a previously opened RD terminal.',{...terminal,...operation},mutation),
  withPolicy(taskTool('list_app_capabilities', 'Read native readiness and task modes. Select app to see recent inference. include_models distinguishes observed results from catalog entries. Supply project_path to resolve an authorized workspace on this target. Set detail=true for native action evidence.',
    { detail, app: sess.app, if_version: versionCondition,
      project_path: taskInput.project_path, include_models: { type: 'boolean', description: 'Read the selected app’s native model catalog. Requires app.' },
      settings_check: { type: 'object', additionalProperties: false, minProperties: 1,
        description: 'Check explicit native model, effort or fast values for the selected app without opening a session.',
        properties: { model: taskInput.model, effort: taskInput.effort, fast: taskInput.fast } },
      include_sessions: { type: 'boolean', default: false } }), { versioned: true, observe: true, projection: 'appCapabilities' }),
  withPolicy(taskTool('list_task_unknown_sources','Count current UNKNOWN task records owned by this paired device, grouped by app, phase, timing window and reason. Historical records without an origin report legacy. Does not read or mutate native sessions.',{app:sess.app},[]), { internal: true }),
  withPolicy(taskTool('list_dispatch_capacity','Read scheduler seats by app. Available seats do not imply native readiness. Use list_app_capabilities for executability. Set detail=true for holders and evidence.',{app:sess.app,detail},[]), { internal: true }),
  withPolicy(taskTool('create_task','Create only. Use start_task on the returned task_id when execution is authorized and ready. ' + taskRouteHelp + ' ' + newTaskApprovalHelp,taskInput,['app','project_path','prompt','operation_id'],mutation), { internal: true, newTask: true, receipt: 'task' }),
  withPolicy(taskTool('submit_task','Submit a prompt with app and project_path, or continue_task_id. Use a stable client_request_id. RD reuses a matching idle session and queues authorized work. When continuing an owned task or selecting an explicit thread, omit approval_mode; existing native approval settings are retained. Do not combine continue_task_id with session_policy=new.',
    {...taskInput, isolation:{type:'string',enum:['current','worktree','clone'],default:'current',
      description:'Create a fresh Git checkout on the execution target. A reported success and exact successful native exit enable serial rebase, project checks and merge.'},
    base:text(256),target_branch:text(256), exact_project: { type: 'boolean', description: 'For a paired target, require the canonical project returned by list_app_capabilities to remain the same at submission.' },
    native_scope: { type: 'object', additionalProperties: false, required: ['access','paths'],
      description: 'Requires scoped_execution=true from list_app_capabilities for this app and target. Workspace routing does not enforce native path isolation.',
      properties: { access: { type: 'string', enum: ['read','write'] },
        paths: { type: 'array', minItems: 1, maxItems: 64, items: text(320) } } },
    exclusive_approval:{type:'boolean',description:'For a new idle Codex backend task using ask, reserve RD approval responses and retain its native approval settings while the task is active. The submitting MCP client can answer via approve_task.'}},['app','project_path','prompt','operation_id'],mutation), { newTask: true, continuation: true, receipt: 'task', routedWriteOrder: 1, recoveryTicket: true }),
  withPolicy(taskTool('start_task','Request execution of the same create-only task using task_id and a stable client_request_id or operation_id. For review_dispatch_capacity, advance independent work and re-evaluate on new capacity evidence. Durably authorized automatic waits start on their own.',{...taskId,...operation},['task_id','operation_id'],mutation), { internal: true, receipt: 'task' }),
  withPolicy(taskTool('get_task','Read the original task and its pending approval or terminal output preview. Follow next_call to wait for a change on the same task without polling. Set detail=true for native IDs and evidence. For UNKNOWN recover on the original ID.',{...taskId,detail,if_version:versionCondition},['task_id']), { projection: 'task', longPoll: true, versioned: true, observe: true }),
  withPolicy(taskTool('list_tasks','List owned ledger tasks, 10 per page by default. Hub calls count only tasks visible to the caller. Direct Relay calls list the paired device ledger. Filter by app, project_path, project_match or state. Reuse filters, order and limit with next_cursor. Counts and complete apply to the returned scope. host_ordinary shows host seat sources across callers, independent of list filters. Pass app for its dispatch slots, include_capacity=true for all or false to omit. Use detail=true for full records.',taskListInput,[]), { projection: 'taskPage', versioned: true }),
  taskTool('mail_peek', 'Preview Task Mailbox messages oldest first without marking them read. Returns messages, unread_count and next_call for more. Omit mailbox for your inbox. Pass task:<id> to inspect owned Worker mail.',
    { mailbox: taskOptional(300), limit: { ...integer(1,10), default:5 }, after_message_id:text(64) }),
  taskTool('mail_wait', 'Wait for unread mail or a change from if_version for up to 25 seconds. Returns the unread page without consuming it. Follow next_call after unchanged.',
    { mailbox: taskOptional(300), limit: { ...integer(1,10), default:5 }, if_version: taskOptional(64), wait_ms: integer(0,25000) }),
  taskTool('mail_status', 'Recover the original write receipt with the same write_action and client_request_id. Use the original Relay and OAuth principal.',
    { write_action: { type: 'string', enum: ['mail_send', 'mail_read', 'mail_ack'] }, client_request_id: clientRequestIdSchema },
    ['write_action', 'client_request_id']),
  taskTool('mail_send', 'Send to task:<id>, session:<thread_id>, dispatch:<attempt_id>, work:<id> (other members), or node:<alias>@idle (idle owned sessions), or reply by message ID. Result, question and escalation request a native wakeup.',
    { to: taskOptional(300), reply_to_message_id: taskOptional(64),
      kind: { type: 'string', enum: ['progress','result','question','escalation','heartbeat','note'] },
      body: text(16384), ...operation }, ['kind','body','operation_id'], mutation),
  taskTool('mail_read', 'Claim the oldest unread Task Mailbox message in result. Set limit to claim a batch in result.messages. unread_count is the remaining total. Use mail_peek to preview or mail_ack to acknowledge exact IDs.',
    { mailbox: taskOptional(300), peek: { type: 'boolean' }, limit: integer(1,10), ...operation }, ['operation_id'], mutation),
  taskTool('mail_ack', 'Acknowledge one message_id or a batch of message_ids in this mailbox, marking each read if needed. Atomic. Returns unread_count.',
    { mailbox: taskOptional(300), message_id: text(64), message_ids: { type:'array', items:text(64), minItems:1, maxItems:10, uniqueItems:true }, ...operation }, ['operation_id'], mutation),
  withPolicy(taskTool('list_task_occupancy','List redacted local dispatch holders across all paired and former devices. Requires ra:control. The ledger state is a candidate for verification, not proof of native activity or staleness.',
    {app:sess.app, limit:integer(1,100), after:taskId.task_id},[]), { localControl: true }),
  withPolicy(taskTool('settle_task_occupancy','Verify one local dispatch holder with its original native driver and release it when terminal or verifiably detached or idle. Requires ra:control. Returns redacted evidence and refuses live or unconfirmed work. Use operation_status with the same client_request_id to recover the receipt.',
    {...taskId,...operation},['task_id','operation_id'],{...mutation,destructiveHint:false,idempotentHint:true}), { localControl: true }),
  withPolicy(taskTool('reconcile_operation','Check existing native evidence for an uncertain send_message operation on its original ID. This never sends work. Read operation_status for the updated receipt.',
    { target_operation_id: operation.operation_id, ...operation }, ['target_operation_id','operation_id'], mutation), { internal: true }),
  withPolicy(taskTool('reconcile_task','Check native evidence for the original task_id. Preserve proven running or waiting work and record an exact terminal result if available. Otherwise release the occupied seat as UNKNOWN. Does not submit, retry, or cancel native work.',{...taskId,...operation},['task_id','operation_id'],{ ...mutation, destructiveHint: false, idempotentHint: true }), { internal: true, receipt: 'task' }),
  withPolicy(taskTool('read_task_output','Read the bounded task ledger progress and output snapshot. if_version omits unchanged text; state and errors are still returned. Use read_session to inspect available native evidence.',{...taskId,if_version:sha256,detail},['task_id']), { projection: 'taskOutput' }),
  withPolicy(taskTool('cancel_task','Cancel a queued task or request a native agent abort. For UNKNOWN, settle on the original ID when native evidence proves no submission or an exact terminal turn. Unresolved UNKNOWN is kept without retrying or aborting. An explicitly issued cancel_ticket preserves the original cancellation identity over an authorized route.',
    {...taskId,...operation,cancel_ticket:{...routeTicket, description:'Private authorization for this exact task and cancellation request ID.'}},['task_id','operation_id'],mutation), { receipt: 'task' }),
  withPolicy(taskTool('approve_task','Answer a native question or permission request through the native app. For kind=permission use decision=once or reject (aliases: allow, approve, yes, deny, no). For kind=question pass answers_json. Codex backend once confirms a command decision when the native server resolves that request. Unconfirmed decisions retain the original request and may be reconciled by native evidence. Codex backend file decisions apply to one request. Extra permissions use the native turn scope shown by grantScope. Coordinators may reject with a reason and may approve only with explicit user authorization. Reject can cancel the turn. Never resend the same request.',{...taskId,kind:{type:'string',enum:['permission','question']},
    request_id:text(140),decision:{type:'string',enum:['once','reject']},answers_json:taskOptional(3200),reason:text(800),...operation},
    ['task_id','kind','request_id','operation_id'],mutation), { receipt: 'task', routedWriteOrder: 2 }),
  taskTool('worker_result','Report the outcome of this dispatch once. Use succeeded when work finished, including when it found issues. Use failed when work did not finish. Recover the original receipt with operation_status.',
    {...taskId,dispatch_id:text(140),status:{type:'string',enum:['succeeded','failed']},summary:taskOptional(4096),...operation},
    ['task_id','dispatch_id','status','operation_id'],{...mutation,idempotentHint:true}),
  taskTool('task_abandon','Release an owned UNKNOWN dispatch and retain its UNKNOWN history. Supply run_id for a Fusion Worker. This does not send a stop request. Recover the original receipt with operation_status.',
    {...taskId,dispatch_id:text(140),run_id:taskOptional(140),...operation},
    ['task_id','dispatch_id','operation_id'],{...mutation,idempotentHint:true}),
  withPolicy(taskTool('retry_task','Retry failed work or a task cancelled before native dispatch with the original task_id and a new client_request_id. An interrupted native turn may have changed files. Inspect get_task and its effects before submitting any new goal. For UNKNOWN verify the original IDs.',{...taskId,...operation},['task_id','operation_id'],mutation), { receipt: 'task', routedWriteOrder: 3 }),

];
const definitionByName = new Map(definitions.map(definition => [definition.name, definition]));
export const definitionForAction = name => definitionByName.get(name);
export const actionPolicy = name => actionPolicies.get(definitionForAction(name)) ?? emptyPolicy;
const actionsMatching = predicate => definitions.filter(predicate).map(definition => definition.name);

export const hostActions = new Set(actionsMatching(definition => actionPolicy(definition.name).host));
export const linuxLiteActions = new Set(['describe', ...actionsMatching(({ name }) => {
  const policy = actionPolicy(name);
  return policy.host || policy.linuxLite;
})]);
export const taskReceiptActions = new Set(actionsMatching(({ name }) => actionPolicy(name).receipt === 'task'));
export const routedWriteActions = new Set(definitions.filter(({ name }) => actionPolicy(name).routedWriteOrder)
  .sort((a, b) => actionPolicy(a.name).routedWriteOrder - actionPolicy(b.name).routedWriteOrder).map(({ name }) => name));

for (const definition of definitions) {
  if (!routedWriteActions.has(definition.name)) continue;
  definition.inputSchema.properties.write_ticket = { ...routeTicket, description: 'Private authorization bound to the complete original write intent.' };
  if (actionPolicy(definition.name).recoveryTicket)
    definition.inputSchema.properties.recovery_ticket = { ...routeTicket, description: 'The corresponding read ticket used for routed submit recovery.' };
}
definitionForAction('mail_ack').inputSchema.oneOf = [{required:['message_id']}, {required:['message_ids']}];
const receiptSchema = definitionForAction('operation_status').inputSchema;
receiptSchema.properties.action.enum = definitions.filter(acceptsClientRequestId).map(def => def.name);
receiptSchema.oneOf = [
  { required: ['operation_id'], not: { anyOf: ['client_request_id', 'receipt_ticket', 'issue_receipt_ticket', 'issue_cancel_ticket', 'task_id', 'prepare_write', 'receipt_request'].map(key => ({ required: [key] })) } },
  { required: ['action', 'client_request_id'], not: { anyOf: ['operation_id', 'receipt_ticket', 'issue_cancel_ticket', 'task_id', 'prepare_write', 'receipt_request'].map(key => ({ required: [key] })) } },
  { required: ['action', 'client_request_id', 'task_id', 'issue_cancel_ticket'],
    properties: { action: { const: 'cancel_task' }, issue_cancel_ticket: { const: true } },
    not: { anyOf: ['operation_id', 'receipt_ticket', 'issue_receipt_ticket', 'prepare_write', 'receipt_request'].map(key => ({ required: [key] })) } },
  { required: ['action', 'client_request_id', 'prepare_write'],
    properties: { action: { enum: [...routedWriteActions] } },
    not: { anyOf: ['operation_id', 'receipt_ticket', 'issue_receipt_ticket', 'issue_cancel_ticket', 'task_id', 'receipt_request'].map(key => ({ required: [key] })) } },
  { required: ['receipt_ticket'], not: { anyOf: ['operation_id', 'action', 'client_request_id', 'issue_receipt_ticket', 'issue_cancel_ticket', 'task_id', 'prepare_write'].map(key => ({ required: [key] })) } },
];
export const usesSessionAddress = name => Boolean(actionPolicy(name).session);
export const usesImplicitSessionAddress = name => Boolean(actionPolicy(name).inferWindow);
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

export function declaredSessionAddress(action, args) {
  if (!usesImplicitSessionAddress(action) || args.window_id !== undefined) return args;
  const routes = taskTransports(agentDefinitions[args.app]?.task);
  return routes.length === 1 && routes[0].windowId ? { ...args, window_id: routes[0].windowId } : args;
}

export function needsSessionWindow(action, args) {
  return usesImplicitSessionAddress(action) && args.window_id === undefined && !isWindowlessTask(args.app);
}

export function publicSessionSchema(action, schema) {
  if (!usesImplicitSessionAddress(action)) return schema;
  const apps = windowedAppIds.filter(app => !isWindowlessTask(app));
  return { ...schema, properties: { ...schema.properties, window_id: { ...schema.properties.window_id,
    description: 'Omit for an unambiguous native session. Keep the exact window from list_sessions for a desktop session with ambiguous ownership.' } },
  oneOf: [...schema.oneOf, { properties: { app: { enum: apps } }, not: { required: ['window_id'] }, required: [] }] };
}
for (const { name, inputSchema } of definitions) {
  if (!usesSessionAddress(name)) continue;
  const { capability } = actionPolicy(name);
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

export function checkArgs(def,args, { deferSessionAddress = false } = {}) {
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('invalid_args');
  if(Object.keys(args).some(k=>!Object.hasOwn(def.inputSchema.properties,k)))throw Error('invalid_args');
  if (def.name === 'operation_status') {
    const issuingReceipt = args.issue_receipt_ticket !== undefined;
    const issuingCancel = args.issue_cancel_ticket !== undefined;
    const preparingWrite = args.prepare_write !== undefined;
    const ticket = args.receipt_ticket !== undefined;
    const byId = args.operation_id !== undefined;
    const request = args.action !== undefined && args.client_request_id !== undefined;
    const validCancel = issuingCancel && args.issue_cancel_ticket === true && args.action === 'cancel_task' && args.task_id !== undefined;
    if ((issuingReceipt || issuingCancel || preparingWrite) && (args.if_version !== undefined || args.wait_ms !== undefined))
      throw Error('invalid_receipt_reference');
    if (!ticket && args.receipt_request !== undefined) throw Error('invalid_receipt_reference');
    if (ticket ? ['operation_id', 'action', 'client_request_id', 'issue_receipt_ticket', 'issue_cancel_ticket', 'task_id', 'prepare_write'].some(key => args[key] !== undefined)
      : byId ? args.client_request_id !== undefined || issuingReceipt || issuingCancel || preparingWrite || args.task_id !== undefined
        : !request || (preparingWrite ? issuingCancel || issuingReceipt || args.task_id !== undefined || !routedWriteActions.has(args.action)
          : issuingCancel ? !validCancel || issuingReceipt : args.task_id !== undefined || issuingReceipt && args.issue_receipt_ticket !== true))
      throw Error('invalid_receipt_reference');
  }
  for(const [name,schema] of Object.entries(def.inputSchema.properties)){
    const value=args[name];
    if(value===undefined&&!def.inputSchema.required.includes(name))continue;
    if (phoneNames.has(def.name) && (schema.type === 'array' || schema.type === 'object')) continue;
    if ((def.name === 'computer_act' || def.name === 'computer_observe') && name === 'image') {
      if (!schema.enum.includes(value)) throw Error('invalid_image');
      continue;
    }
    if (schema.type === 'object') {
      if (def.name === 'computer_observe' && name === 'region') {
        try { checkArgs({name:'desktop_region',inputSchema:schema}, value); }
        catch { throw Error('invalid_region'); }
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_'+name);
      if (name === 'settings_check' && (!args.app || !Object.keys(value).length || Object.entries(value).some(([key, setting]) => {
        const field = schema.properties[key];
        return !Object.hasOwn(schema.properties, key) || typeof setting !== 'string' || !setting.length
          || setting.length > field.maxLength || setting.includes('\0');
      }))) throw Object.assign(Error('invalid_args'), { fields: ['settings_check'] });
      continue;
    }
    if (schema.type === 'array') {
      if (def.name === 'computer_act' && name === 'steps') { validateSteps(value,checkArgs); continue; }
      if (def.name === 'list_nodes' && name === 'targets') {
        if (!Array.isArray(value) || value.length > schema.maxItems || value.some(target =>
          typeof target !== 'string' || target.length < schema.items.minLength || target.length > schema.items.maxLength || target.includes('\0')))
          throw Error('invalid_targets');
        continue;
      }
      if (def.name === 'mail_ack' && name === 'message_ids') {
        if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems
            || new Set(value).size !== value.length || value.some(id => typeof id !== 'string'
              || !id.length || id.length > schema.items.maxLength || id.includes('\0')))
          throw Error('invalid_message_ids');
        continue;
      }
      if (def.name === 'gate_create' && name === 'options') {
        if (!Array.isArray(value) || !value.length || value.length > schema.maxItems
            || value.some(choice => typeof choice !== 'string' || !choice.trim() || choice.length > schema.items.maxLength
              || choice.includes('\0'))) throw Error('invalid_options');
        continue;
      }
      if (def.name === 'feedback_batch' && name === 'results') {
        if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems)
          throw Error('invalid_results');
        for (const result of value) checkArgs({ name: 'feedback_result', inputSchema: schema.items }, result);
        continue;
      }
      if (def.name === 'fusion_update' && name === 'answers') {
        if (!Array.isArray(value) || !value.length || value.length > schema.maxItems
            || value.some(row => !Array.isArray(row) || row.length > schema.items.maxItems
              || row.some(item => typeof item !== 'string' || item.length > schema.items.items.maxLength || item.includes('\0'))))
          throw Error('invalid_fusion_answers');
        continue;
      }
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
  if (def.name === 'release_file' && (args.path === undefined) !== (args.project_path === undefined))
    throw Error(args.path === undefined ? 'invalid_path' : 'invalid_project_path');
  if (def.name === 'mail_ack' && (args.message_id === undefined) === (args.message_ids === undefined))
    throw Object.assign(Error('invalid_args'), { fields: ['message_id', 'message_ids'] });
  if (['gate_status','gate_create'].includes(def.name)
      && [args.task_id,args.work_id,args.gate_id].filter(Boolean).length !== 1) throw Error('invalid_gate_selector');
  if (def.name === 'queue_action' && args.action !== 'clear' && !args.queue_id) throw Error('invalid_queue_id');
  if (def.name === 'read_task_diagnostics' && Boolean(args.task_id) === Boolean(args.operation_id))
    throw Error('invalid_diagnostic_selector');
  if (def.name === 'send_message' && !agentDefinitions[args.app]?.task?.imageOnlyInput && !args.message.trim()) throw Error('invalid_message');
  if (usesSessionAddress(def.name) && !deferSessionAddress) {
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
  if (def.name === 'read_session') {
    const view = args.view ?? (args.summary ? 'summary' : 'history');
    if (view !== 'history' && (args.before !== undefined || args.limit !== undefined))
      throw Object.assign(Error('invalid_view'), { fields: ['before', 'limit'].filter(key => args[key] !== undefined) });
    if ((view === 'settings') !== (args.kind !== undefined)) throw Error('invalid_kind');
  }
  if (def.name === 'read_file' && args.end_line !== undefined && args.end_line < (args.start_line ?? 1))
    throw Error('invalid_end_line');
  if (phoneNames.has(def.name)) validateMcpPhoneArgs(def.name,args);
}
