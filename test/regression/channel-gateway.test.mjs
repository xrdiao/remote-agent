
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeChannelText } from '../../server/channels/routing.mjs';
import { ConversationGateway } from '../../server/channels/gateway.mjs';

const binding = { owner: 'owner', target: 'old-node', app: 'codex',
  project_path: '/first', projects: { 'new-node': '/second' } };
const msg = (id, text) => ({ sender: 'owner', id, text });
function fixture(state = {}, options = {}) {
  const calls = [], sent = [], reports = [], tasks = new Map(), operations = new Map();
  let unknown = options.uncertain, sequence = 0, ack = 0, sub = 0;
  const events = [];
  const call = async (action, params, target) => {
    calls.push({ action, params, target });
    if (action === 'list_nodes') return { nodes: [{ alias: '远程', computer_id: 'new-node',
      applications: [{app:'claude',available:2}], capability_state:'observed', effective_access: 'control' }] };
    if (action === 'list_sessions') return { sessions: [{ app: 'claude', title: '计划',
      workspace: '/second', session_id: 'canonical-session' }] };
    if (action === 'submit_task') {
      const task_id = 'task-' + ++sequence;
      const receipt = { task_id, state: 'ACKNOWLEDGED' };
      operations.set(params.client_request_id, receipt);
      tasks.set(task_id, { task_id, target, state: options.pending ? 'WAITING' : 'RUNNING',
        ...(options.pending && { pending: options.pending }) });
      if (unknown) throw Error('connection_closed');
      return receipt;
    }
    if (action === 'operation_status') return unknown ? { state: 'UNKNOWN' }
      : operations.get(params.client_request_id) ?? { state: 'UNKNOWN' };
    if (action === 'update_event_subscription') {
      if (params.op === 'subscribe') return { id: 'sub-' + ++sub };
      if (params.op === 'ack') ack = params.cursor;
      if (params.op === 'unsubscribe' && options.failCleanup) throw Error('temporary_cleanup_failure');
      return { id: params.id };
    }
    if (action === 'pull_events') {
      if (options.missing) { options.missing = false; return { error: 'subscription_not_found' }; }
      return options.truncated ? { events: [], truncated: true, cursor: 90 }
        : { events: events.filter(row => row.cursor > ack), cursor: events.at(-1)?.cursor ?? ack };
    }
    if (action === 'get_task') {
      const task = tasks.get(params.task_id);
      if (!task) return { error: 'task_not_found' };
      if (target) assert.equal(target, task.target);
      return task;
    }
    if (action === 'read_task_output') {
      const task = tasks.get(params.task_id);
      if (target) assert.equal(target, task.target);
      return { output: '结果 ' + task.task_id };
    }
    throw Error(action);
  };
  let stored;
  const create = (runtime = state) => new ConversationGateway({ call, channelId: 'channel',
    binding: { ...binding, ...options.binding }, state: runtime,
    save: async () => { stored = structuredClone(runtime); },
    send: async row => { sent.push(row); return { accepted: true }; },
    report: (...row) => reports.push(row) });
  const attention = id => events.push({ cursor: 1 + events.length, event_id: 'attention-' + id,
    computer_id: tasks.get(id).target, data: { task_id: id, name: 'task.approval_required' } });
  const complete = (id, announce = true) => {
    const task = tasks.get(id);
    task.state = 'COMPLETED';
    if (announce) events.push({ cursor: 1 + events.length, event_id: 'event-' + id, computer_id: task.target,
      data: { task_id: id, name: 'task.completed' } });
  };
  return { create, state, calls, sent, tasks, reports, attention, complete, saved: () => stored,
    resolve: () => { unknown = false; }, submits: () => calls.filter(row => row.action === 'submit_task') };
}

test('native attention notification identifies its task and request and links to the PWA without deciding', async () => {
  const pending = { request_id: 'native-request-7', choices: ['approve', 'reject'] };
  const computer = '8d4d1e7bdc73abff';
  const f = fixture({}, { pending, binding: { target: computer } }), gateway = f.create();
  await gateway.receive(msg('pending', '继续当前工作'));
  Object.assign(f.tasks.get('task-1'), { app: 'codex', window_id: 'backend', thread_id: 'native-thread', project: '/first' });
  f.attention('task-1');
  await gateway.pump();
  const notice = f.sent.find(row => row.kind === 'task' && row.text.includes('需要人工处理'));
  assert.match(notice.text, /任务 ID：task-1/);
  assert.match(notice.text, /native-request-7/);
  const url = new URL(notice.text.split('\n').at(-1));
  assert.equal(url.origin + url.pathname, 'https://xrdiao.github.io/remote-agent/');
  assert.deepEqual(JSON.parse(new URLSearchParams(url.hash.slice(1)).get('win')),
    { computer, win: 'codex', windowId: 'backend', threadId: 'native-thread', project: { root: '/first' } });
  assert.equal(f.calls.some(row => ['approve_task', 'answer_task_question'].includes(row.action)), false);
});

test('the configured approval mode also reaches explicit new sessions after switching routes', async () => {
  const f = fixture({ route: { ...binding, new_task_approval_mode: 'approve_for_me' } },
    { binding: { new_task_approval_mode: 'ask' } });
  const gateway = f.create();
  await gateway.receive(msg('first', '首次'));
  await gateway.receive(msg('new', '新建 Codex 会话：开始'));
  await gateway.receive(msg('resume', '继续'));
  assert.deepEqual(f.submits().map(row => row.params.approval_mode), ['ask', 'ask', undefined]);
  assert.equal(f.submits()[2].params.continue_task_id, 'task-2');
});

test('ordinary text and natural routing use exact session and original result routes', async () => {
  const f = fixture(), gateway = f.create();
  assert.equal((await gateway.receive(msg('one', '分析实验结果'))).taskId, 'task-1');
  await gateway.receive(msg('two', '再简洁一点'));
  assert.equal(f.submits()[1].params.continue_task_id, 'task-1');
  await gateway.receive(msg('three', '用远程的 Claude，分析第二个项目'));
  const switched = f.submits()[2];
  assert.equal(switched.target, 'new-node');
  assert.equal(switched.params.app, 'claude');
  assert.equal(switched.params.project_path, '/second');
  assert(!switched.params.continue_task_id);
  await gateway.receive(msg('four', '打开会话 计划：继续'));
  assert.equal(f.submits()[3].params.session_id, 'canonical-session');
  assert.equal(f.submits()[3].target, 'new-node');
  await gateway.receive(msg('five', '切回默认助手，再汇总'));
  assert.equal(f.submits()[4].params.continue_task_id, 'task-2');
  assert.equal(f.submits()[4].target, 'old-node');
  await gateway.receive(msg('six', '新建 Claude 会话'));
  await gateway.receive(msg('seven', '开始新的对话'));
  assert.equal(f.submits()[5].params.session_policy, 'new');
  assert.equal(f.submits()[5].params.app, 'claude');
  await gateway.receive(msg('eight', '新建一个文件，写入摘要'));
  assert.equal(f.submits()[6].params.prompt, '新建一个文件，写入摘要');
  assert.equal((await gateway.receive(msg('one', '分析实验结果'))).duplicate, true);
  f.complete('task-3');
  f.complete('task-1');
  await gateway.pump();
  assert.deepEqual(f.sent.filter(row => row.kind === 'task').map(row => row.text), ['结果 task-3', '结果 task-1']);
  assert(!f.state.tasks.some(row => ['task-1','task-3'].includes(row.id)));
});

test('uncertain task only uses its original receipt and durable later text survives restart', async () => {
  const f = fixture({}, { uncertain: true }), gateway = f.create();
  assert.equal((await gateway.receive(msg('one', 'first'))).pending, true);
  assert.equal((await gateway.receive(msg('two', 'second'))).recorded, true);
  assert.deepEqual(f.saved().turns.map(row => row.text), ['first','second']);
  const resumed = f.create(f.saved());
  await resumed.pump();
  assert.equal(f.submits().length, 1);
  f.resolve();
  await resumed.pump();
  await resumed.pump();
  assert.equal(f.submits().length, 2);
  const lookup = f.calls.find(call => call.action === 'operation_status');
  assert.equal(lookup.params.client_request_id, f.submits()[0].params.client_request_id);
  assert.equal(f.submits()[1].params.continue_task_id, 'task-1');
});

test('event gap and removed subscription reconcile real terminal state and retry cleanup', async () => {
  const options = { truncated: true, missing: true, failCleanup: true };
  const f = fixture({ cleanup: ['legacy-sub'] }, options), gateway = f.create();
  await gateway.receive(msg('one', 'first'));
  await gateway.pump();
  assert.equal(f.state.subscription, undefined);
  f.complete('task-1', false);
  await gateway.pump();
  assert.equal(f.sent.filter(row => row.kind === 'task').length, 1);
  assert.deepEqual(f.state.tasks, []);
  assert.deepEqual(f.state.cleanup, ['legacy-sub']);
  options.failCleanup = false;
  const resumed = f.create(f.saved());
  await resumed.pump();
  assert.deepEqual(f.saved().cleanup, []);
  assert.equal(f.sent.filter(row => row.kind === 'task').length, 1);
});

test('channel switching uses the MCP application list and preserves unknown readiness', async () => {
  const node = {alias:'remote',computer_id:'new-node',effective_access:'control',capability_state:'observed'};
  const select = () => routeChannelText(async () => ({nodes:[node]}),'用 remote 的 Claude，测试',binding,binding,'route-1');
  await assert.rejects(select(), /无法创建任务/);
  node.applications = [{app:'claude',can_create_task:false}];
  await assert.rejects(select(), /无法创建任务/);
  node.capability_state = 'unknown';
  delete node.applications;
  assert.equal((await select()).binding.target, 'new-node');
});
