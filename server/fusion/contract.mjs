import path from 'node:path';

export const RA_MAIN_SWEEP = 'After events or handoffs, review the authorized outstanding work; check changed or uncertain state, not unchanged evidence.';
export const RA_WORK_GUIDANCE = [
  'Choose agents, models, effort and speed by task fit, cost and user requirements. Use supported native settings; reuse matching idle sessions, creating only when needed. Run independent work within actual per-app capacity.',
  'Send only goals, essential changes, constraints and completion conditions. Reuse context, authorization and valid evidence.',
  'RA schedules submitted tasks and automatically refills authorized capacity queues on their original IDs. Controllers plan, verify and dispatch subsequent work; do not restart automatic waits.',
  'Track requirements, dependencies, task IDs, evidence and next actions. Use stable request IDs; reconcile UNKNOWN on original IDs with native evidence. Match and deduplicate events by ID, type, time, device, project, task, thread and native receipt. Distinguish submission, native outcome, acceptance, delivery, wake and handling.',
  RA_MAIN_SWEEP + ' Advance independent ready work, merge verified candidates and deliver promptly. When authorized and safe, load frozen builds and test affected real entry points. Request only necessary native or host permission.',
  'Honor latest user instructions and explicit stops; resume stopped scope only on user direction. Before waiting or ending, complete ready handoffs and acceptance. Finish with evidence or record the exact outstanding work and next trigger.',
].join('\n');
export const RA_MCP_GUIDANCE = [
  'Use ra_read to discover and observe and ra_control for authorized actions. Use describe for recipes or pass action for a ready-to-call example. Set detail=true when you need the full schema or evidence.',
  'Supply a stable client_request_id for each write. Use operation_status for the original receipt and associated progress. get_task may observe native status and includes terminal output previews.',
  'list_app_capabilities combines native readiness and scheduler slots. Read and verify an event before acknowledging it.',
].join('\n');

export const FUSION_READ_ACTIONS = ['read_workspace', 'read_task', 'list_projects', 'list_models'];
const SNAPSHOT_ACTIONS = ['read_workspace', 'read_task', 'list_models'];
export const FUSION_ACTIONS = ['dispatch', 'continue_task', 'deliver', 'ask_user', 'cancel_task'];
export const LEGACY_FUSION_ACTIONS = [...FUSION_READ_ACTIONS, 'create_work', 'plan', 'review', 'wait', 'finish', ...FUSION_ACTIONS];
export const FUSION_STATUS_WAIT_MS = 35000;

export function waitsInlineForFusionControl(run, action) {
  if (!run.projectScoped || !['dispatch', 'continue_task'].includes(action?.action)) return false;
  if (action.wake) return action.wake === 'inline';
  const shortRead = task => task && !task.target && !task.peerComputers && !task.peerGrants && !task.workerProject?.host && task.access !== 'write' && !task.dependsOn?.length;
  if (action.action === 'continue_task') return !!shortRead(run.tasks.find(task => task.id === action.taskId));
  return Array.isArray(action.tasks) && action.tasks.length > 0 && action.tasks.length <= 4 && action.tasks.every(shortRead);
}

export const ACTION_FIELDS = {
  read_task: ['taskId'], list_models: ['app'], create_work: ['title', 'goal'],
  plan: ['workId', 'summary', 'scope', 'criteria', 'requiresConfirmation'], dispatch: ['workId', 'tasks'],
  continue_task: ['taskId'], review: ['taskId', 'verdict'],
  ask_user: ['workId', 'question'], cancel_task: ['taskId', 'reason'],
  finish: ['workId', 'summary'], deliver: ['workId'],
};
export const WORKSPACE_VIEWS = ['overview', 'dispatch', 'worker', 'reviews', 'history', 'protocol'];
export const MODEL_VIEWS = ['index', 'profile'];
export const MODEL_PAGE_LIMIT = 8;
export const EVIDENCE_FIELDS = { criterion: '返回的标准ID，不是标准正文', detail: '主控实际核对的证据和结论',
  reference: '证据位置；本轮主控成果填 management.evidenceReference',
  attemptId: 'finish引用已结束的来源时填写；本轮主控成果省略此字段。review使用顶层attemptId' };
export class FusionControlError extends Error {
  constructor(message, field, expected, read) {
    super(message); this.feedback = { message, field, expected, ...(read ? { read } : {}) };
  }
}
const workspaceIndex = () => ({ action: 'read_workspace' });
function queryObject(action, query = {}, read) {
  if (!query || typeof query !== 'object' || Array.isArray(query))
    throw new FusionControlError(`${action} 需要有效的 query 对象`, 'query', 'JSON 对象，或省略 query', read);
  return query;
}

// Older native workbenches could send a JSON string in input for read calls.
export function normalizeFusionRead(action) {
  if (!SNAPSHOT_ACTIONS.includes(action?.action) || !Object.hasOwn(action, 'input')) return action;
  const { input, ...fields } = action;
  if (fields.query !== undefined) return fields;
  try { return { ...fields, query: typeof input === 'string' ? JSON.parse(input) : input }; }
  catch { throw new FusionControlError('请使用有效的 query 对象', 'query', 'JSON 对象，或省略 query', workspaceIndex()); }
}
export function workspaceQuery(options, workId) {
  const read = typeof workId === 'string' && workId.trim() ? { action: 'read_workspace', workId } : workspaceIndex();
  const query = queryObject('read_workspace', options, read);
  if (workId !== undefined) {
    if (typeof workId !== 'string' || !workId.trim()) throw new FusionControlError('工作详情需要顶层workId', 'workId', 'works[].id，复制对应read', read);
    if (query.view !== undefined || query.id !== undefined) throw new FusionControlError('工作详情由顶层workId选择，query 只填 section 及分页条件',
      'query', '省略 query，或仅给 section/offset/length', read);
    return { ...query, view: 'work', id: workId };
  }
  if (query.view === 'work') throw new FusionControlError('工作详情请使用顶层workId，不再使用 query.view/id', 'workId', 'works[].id，复制对应read',
    typeof query.id === 'string' && query.id.trim() ? { action: 'read_workspace', workId: query.id } : read);
  if (query.view && !WORKSPACE_VIEWS.includes(query.view)) throw new FusionControlError('read_workspace 需要有效的 query.view；子代理列表在默认agents',
    'query.view', { values: WORKSPACE_VIEWS, agents: '默认回执agents为子代理索引；复制agents[].read读取详情' }, read);
  if (query.view === 'worker' && (typeof query.id !== 'string' || !query.id.trim()))
    throw new FusionControlError('worker详情需要id；列表从默认read_workspace读取', 'query.id', 'agents[].id，复制对应read', read);
  return query;
}
export function modelQuery(options, app = 'all') {
  return validateModelQuery(queryObject('list_models', options, { action: 'list_models', app }), app);
}
export function validateModelQuery(query, app = 'all') {
  const read = { action: 'list_models', app };
  if (query.view && !MODEL_VIEWS.includes(query.view))
    throw new FusionControlError('模型目录包含原生型号与设置', 'query.view', MODEL_VIEWS, read);
  if (query.snapshotIds !== undefined && !Array.isArray(query.snapshotIds))
    throw new FusionControlError('snapshotIds 需要列表', 'query.snapshotIds', '原生快照 ID', read);
  if (query.offset !== undefined && (!Number.isInteger(query.offset) || query.offset < 0))
    throw new FusionControlError('offset 需要非负整数', 'query.offset', '非负整数', read);
  if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MODEL_PAGE_LIMIT))
    throw new FusionControlError('limit 须为 1–8', 'query.limit', { min: 1, max: MODEL_PAGE_LIMIT }, read);
  if (query.view === 'profile' && (typeof query.model !== 'string' || !query.model.trim()))
    throw new FusionControlError('模型详情需要型号', 'query.model', '原生型号', read);
  return query;
}
export function scopeList(value, field, read) {
  const expected = { type: '非空项目相对路径列表', example: ['.'], note: "'.'表示项目根目录；仅在需要该范围时选择，解释写summary" };
  if (!Array.isArray(value) || !value.length || value.some(item => typeof item !== 'string' || !item.trim()))
    throw new FusionControlError(`${field} 需要非空文字列表`, field, expected, read);
  for (const item of value) {
    const file = item.replaceAll('\\', '/'), normalized = path.posix.normalize(file);
    if (path.posix.isAbsolute(file) || /^[a-z]:\//i.test(file) || normalized === '..' || normalized.startsWith('../'))
      throw new FusionControlError(`${field} 需要项目相对路径：${item}`, field, expected, read);
  }
  return value;
}
// Normalize new question choices at the write boundary. Existing v2 shards may
// contain scalar choices from older clients; FusionStore reads them unchanged.
export function normalizeFusionQuestionOptions(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64)
    throw new FusionControlError('ask_user.options 需要至多 64 项的文字选项数组', 'options', '字符串、有限数字或布尔值的数组');
  return value.map((option, index) => {
    const valid = typeof option === 'string' || typeof option === 'boolean'
      || typeof option === 'number' && Number.isFinite(option);
    const label = valid ? String(option) : '';
    if (!valid || !label.trim() || label.length > 1000)
      throw new FusionControlError(`ask_user.options[${index}] 需要有效的文字选项`,
        `options[${index}]`, '非空字符串、有限数字或布尔值（最长 1000 字符）');
    return label;
  });
}

export function validateFusionAction(action) {
  if (!action || !LEGACY_FUSION_ACTIONS.includes(action.action)) throw new FusionControlError('未知或缺少 RA 管理动作', 'action', LEGACY_FUSION_ACTIONS, workspaceIndex());
  const missing = (ACTION_FIELDS[action.action] || []).filter(field => action[field] === undefined || action[field] === null);
  if (missing.length) throw new FusionControlError(`${action.action} 缺少参数：${missing.join(', ')}；请按 read_workspace.protocol.required 一次补齐`,
    missing[0], ACTION_FIELDS[action.action], { action: 'read_workspace', query: { view: 'protocol' } });
  if (action.action === 'plan' && action.tasks !== undefined) throw new FusionControlError('plan 仅登记范围和完成标准；请将 tasks 交给 dispatch，不能将方案登记当作任务已派发', 'tasks', 'tasks属于dispatch，plan不派工', workspaceIndex());
  if (action.action === 'ask_user') normalizeFusionQuestionOptions(action.options);
  if (action.action === 'list_models') return modelQuery(action.query, action.app);
  if (action.action === 'read_workspace') return workspaceQuery(action.query, action.workId);
  if (action.action === 'read_task' && action.query !== undefined)
    return queryObject('read_task', action.query, { action: 'read_task', taskId: action.taskId });
}
const string = { type: 'string' }, strings = { type: 'array', items: string };
const scope = { ...strings, minItems: 1, description: 'Non-empty project-relative filesystem paths; ["."] means the project root. Put explanations in summary, never inside a path.' };
const criterion = { type: 'object', additionalProperties: false, required: ['id', 'text'], properties: { id: string, text: string } };
const execution = { type: 'object', additionalProperties: false, properties: {
  app: { ...string, description: 'A registered native application ID from read_workspace.apps.' },
  model: { ...string, description: 'Exact model ID returned by list_models.' },
  effort: { ...string, description: 'Choose exactly one effort from the selected list_models model efforts[]; if that list is empty, pass an empty string. Do not invent low/medium/high.' },
} };
const dispatchExecution = { ...execution, properties: {
  ...execution.properties,
  input: { ...string, description: 'Only essential context the Worker lacks, changes and constraints for this attempt, including any explicit stop condition. The task fields carry the goal, scope and acceptance.' },
} };
const cost = { type: 'object', additionalProperties: false, required: ['reason', 'sources'], properties: {
  selfExecute: string, delegate: string, overhead: string, reason: { ...string, description: 'Task fit and total coordination cost.' },
  sources: { ...strings, description: 'IDs of real capability snapshots, not event IDs.' },
  estimate: { type: 'object', additionalProperties: false, required: ['amount', 'unit'], properties: { amount: { type: 'number' }, unit: string } },
} };
const task = { type: 'object', additionalProperties: false, required: ['goal', 'scope', 'acceptance'], properties: {
  id: string, goal: string, scope, access: { type: 'string', enum: ['read', 'write'] },
  peerComputers: { ...strings, description: 'For a local Worker, select computer IDs from the current work’s caller-authorized peerComputers. Separate from target (remote Worker placement).' },
  dependsOn: { ...strings, description: 'Main-selected predecessor task IDs. All must be accepted before execution; independent tasks may run concurrently regardless of app, project or write access.' },
  acceptance: { ...strings, minItems: 1, description: 'An array of plain criterion text, not objects. RA returns the resulting criterion IDs.' },
  required: { type: 'boolean' },
} };
const worker = { type: 'object', required: ['workerId', 'label'],
  properties: { workerId: { type: ['string', 'null'] }, label: string } };
const dispatchedTask = { ...task, properties: { ...task.properties, execution: dispatchExecution, cost, worker, workerId: string, prompt: string } };
const evidence = { type: 'object', additionalProperties: false, required: ['criterion', 'detail', 'reference'], properties: {
  ...Object.fromEntries(Object.entries(EVIDENCE_FIELDS).map(([name, description]) => [name, { ...string, description }])),
} };
export const FUSION_TOOLS = [{ type: 'function', name: 'ra_fusion',
  description: '发现原生模型、派工和验收。用 list_models(app=all) 查看已打开软件，按返回的 read 读取详情。',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: LEGACY_FUSION_ACTIONS }, workId: { ...string, description: 'read_workspace工作详情直接填此ID；query 只填 section 及分页条件。其他动作使用同一真实工作ID。' }, taskId: string, attemptId: string,
    title: string, goal: string, project: { type: 'object', additionalProperties: false, required: ['root'], properties: { root: string, host: string } }, app: { ...string, description: 'list_models: native app ID, or all for connected software. Execution always uses a native app ID.' }, summary: { ...string, description: 'review: concise work memory with conclusion, verification and remaining issues; do not copy logs. plan/finish: scope or delivery summary.' }, scope,
    criteria: { type: 'array', minItems: 1, items: criterion }, requiresConfirmation: { type: 'boolean',
      description: 'Required for plan. True when user or project approval is still needed.' }, policyEvidence: string,
    tasks: { type: 'array', minItems: 1, items: dispatchedTask },
    query: { type: 'object', description: 'Read options such as view, section and pagination.' },
    prompt: { ...string, description: 'Changes and instructions for continuing the same task.' },
    execution, cost,
    verdict: { type: 'string', enum: ['accept', 'rework'] }, evidence: { type: 'array', items: evidence },
    reason: string, question: string, options: strings,
  } },
}];

export const FUSION_READ_TOOL = {
  name: 'ra_fusion_read',
  description: '查看当前工作台、任务、已登记的模型及详情。读取不刷新资料，也不确认收到事件。',
  annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: SNAPSHOT_ACTIONS }, workId: string, taskId: string, attemptId: string, app: string, query: { type: 'object' },
  } },
};

export function validateFusionSnapshot(action) {
  if (!SNAPSHOT_ACTIONS.includes(action?.action)) throw new Error('仅支持读取当前 Fusion 工作台、任务和已登记的模型索引');
  const query = validateFusionAction(action);
  return query;
}

const fastExecution = { type: 'object', additionalProperties: false, properties: {
  app: { ...string, description: 'Optional executor from the supplied context.' },
  model: { ...string, description: 'Optional model. Defaults to the matching Worker or executor.' },
  effort: { ...string, description: 'Optional effort from the supplied executor. Include it if the user specifies it.' },
} };
const fastTask = {
  ...task, required: ['goal', 'scope'],
  properties: { ...task.properties, workerId: string, target: string, execution: fastExecution, prompt: string },
};
const conclusion = {
  type: 'object', additionalProperties: false, required: ['attemptId', 'summary'],
  properties: { attemptId: string, summary: string },
};
export const FUSION_FAST_TOOLS = [{ ...FUSION_TOOLS[0],
  description: 'Dispatch independent Workers in one call. Continue an existing task on its Worker. Deliver once with a summary and a verified conclusion for every new required result. Use ask_user or cancel_task when blocked.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: FUSION_ACTIONS },
    workId: { ...string, description: 'Omit when the current turn handles one work item.' }, taskId: string, attemptId: string,
    tasks: { type: 'array', minItems: 1, maxItems: 24, items: fastTask },
    wake: { type: 'string', enum: ['batch', 'each', 'inline'], description: 'Short local read-only dispatches and continuations can return in the current turn. Use batch to detach or dispatch with each for individual wakeups.' },
    execution: fastExecution, prompt: string, summary: string,
    conclusions: { type: 'array', maxItems: 96, items: conclusion, description: 'Verified native results. To release dependent jobs before final delivery, submit conclusions without a summary.' },
    reason: string, question: string, options: strings,
  } },
}];
