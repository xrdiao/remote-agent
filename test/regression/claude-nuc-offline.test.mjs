// Offline behaviour checks with a synthetic SDK and an isolated HOME. No Claude process, network, profile or relay is used.
// Run: HOME=<empty dir> CANDIDATE=<candidate dir> node --test offline.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.CANDIDATE, home = os.homedir();
assert.ok(home.startsWith(import.meta.dirname + '/.test-'), 'isolated HOME required');
const load = file => import(pathToFileURL(path.join(ROOT, file)).href);
const project = path.join(home, 'proj'), other = path.join(home, 'other'), outside = path.join(home, 'outside.txt');
fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(other, { recursive: true });
fs.writeFileSync(outside, 'secret'); fs.writeFileSync(path.join(project, 'a.txt'), 'hello');
try { fs.symlinkSync(outside, path.join(project, 'link.txt')); } catch {}
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const { claudeCode } = await load('server/drivers/claude/state.mjs');
const { Session } = await load('server/session.mjs');
const { CommandScheduler } = await load('server/ws/scheduler.mjs');
const { registerUpload, uploads } = await load('lib/uploads.mjs');
const { overviewSnapshot, overviewPreview } = await load('server/overview.mjs');
const { refreshClaudeOverview: refreshHeadlessOverview } = await load('server/drivers/claude/overview.mjs');
const { manageOverviewSession } = await load('server/overview-actions.mjs');
const { claudeSettings } = await load('server/drivers/claude/settings.mjs');
const { computerId, saveState } = await load('lib/auth.mjs');
const T = await load('server/drivers/claude/transcript.mjs');
const { getTaskAdapter, getUiAdapter } = await load('server/agents/registry.mjs');
const { readLibrary } = await load('lib/session-library.mjs');

const store = new Map(); // id -> {cwd, rows, customTitle, archived, mtime}
const queries = [];
let controllerStatus, emptyUsage = false;
const accountInfo = { email: 'account@example.test', subscriptionType: 'max', apiProvider: 'firstParty' };
let script = null, clock = Date.now() - 60000;
const stampRow = (type, id, message, extra = {}) => ({ type, uuid: randomUUID(), session_id: id, message, parent_tool_use_id: null, parent_agent_id: null, timestamp: new Date(clock += 100).toISOString(), ...extra });
const infoOf = (id, s) => ({ sessionId: id, cwd: s.cwd, summary: s.summary || 'sum', customTitle: s.customTitle, lastModified: s.mtime, fileSize: s.rows.length * 100, ...(s.archived && { archived: true }) });
const sdk = {
  listSessions: async ({ dir } = {}) => [...store].filter(([, s]) => !dir || s.cwd === dir).map(([id, s]) => infoOf(id, s)),
  getSessionInfo: async (id, { dir }) => store.get(id)?.cwd === dir ? infoOf(id, store.get(id)) : undefined,
  getSessionMessages: async (id, { dir }) => store.get(id)?.cwd === dir ? structuredClone(store.get(id).rows) : [],
  renameSession: async (id, title) => { store.get(id).customTitle = title; store.get(id).mtime = Date.now(); },
  archiveSession: async id => { store.get(id).archived = true; },
  deleteSession: async id => { store.delete(id); },
  query({ prompt, options }) {
    const q = { options, sent: [], closed: false, calls: [] };
    queries.push(q);
    const id = options.resume || options.sessionId;
    const gen = (async function* () {
      for await (const message of prompt) {
        q.sent.push(message);
        yield* script(q, id, message);
      }
    })();
    return Object.assign(gen, { close() { q.closed = true; },
      accountInfo: async () => accountInfo,
      async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(opts) {
        q.calls.push(['get_usage', opts]);
        assert.equal(options.persistSession, false);
        assert.deepEqual(opts, { skipBehaviors: true });
        return { subscription_type: accountInfo.subscriptionType, rate_limits_available: true,
          rate_limits: emptyUsage ? null : { five_hour: { utilization: 0, resets_at: null } }, behaviors: null };
      },
      interrupt: async () => { q.calls.push(['interrupt']); return { still_queued: [] }; },
      mcpServerStatus: async () => {
        const server = options.mcpServers?.['ra-fusion'];
        if (!server) return [];
        if (controllerStatus) return controllerStatus;
        return server.type === 'sdk' ? [{ name: 'ra-fusion', status: 'connected', source: 'sdk',
          tools: [{ name: 'ra_fusion' }, { name: 'ra_fusion_read' }] }]
          : [{ name: 'ra-fusion', status: 'failed', error: 'TypeError dialing http://127.0.0.1:37685/fixture (ECONNREFUSED)' }];
      },
      setModel: async value => { q.calls.push(['model', value]); }, setPermissionMode: async mode => { q.calls.push(['mode', mode]); return { mode }; },
      initializationResult: async () => ({ models: [{ value: 'default', displayName: 'Default' }, { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5', description: 'd' },
        { value: 'sonnet', displayName: 'Sonnet' }], commands: [{ name: 'compact', description: 'Compact', argumentHint: '' }, { name: 'review', description: 'Review', argumentHint: '<pr>' }], account: { email: 'x@y' } }) });
  },
};
claudeCode.loadSdk = async () => ({ sdk, version: 'test' });
claudeCode.executable = async () => ({ pathToClaudeCodeExecutable: '/fake/protected-launcher' });
claudeCode.readAgents = async () => ({ state: 'ready', rows: [] });

const save = (id, row) => { const s = store.get(id); s.rows.push(row); s.mtime = Date.now(); };
let hold = null, approval = null, questionFixture = null;
// init → text partial → thinking/tool_use → approval → tool_result → final text → result
script = async function* (q, id, message) {
  if (!store.has(id)) store.set(id, { cwd: q.options.cwd, rows: [], mtime: Date.now() });
  save(id, { ...stampRow('user', id, message.message), uuid: message.uuid });
  const base = { session_id: id, parent_tool_use_id: null };
  yield { ...base, type: 'system', subtype: 'init', model: 'claude-opus-5', permissionMode: q.options.permissionMode || 'acceptEdits', capabilities: ['interrupt_receipt_v1'], slash_commands: ['compact', 'review', 'exit', 'extra'], terminal_slash_commands: ['exit'] };
  yield { ...base, type: 'user', isReplay: true, uuid: message.uuid, message: message.message };
  yield { ...base, type: 'stream_event', user_message_uuid: message.uuid, event: { type: 'message_start', message: { id: 'm1' } } };
  yield { ...base, type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } };
  yield { ...base, type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Wor' } } };
  if (hold) await hold.promise;
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 85, cache_creation_input_tokens: 0 };
  const a1 = stampRow('assistant', id, { id: 'm1', model: 'claude-opus-5', content: [{ type: 'text', text: 'Working ![x](a.png)' }], usage, stop_reason: null });
  yield { ...a1, user_message_uuid: message.uuid }; save(id, a1);
  yield { ...base, type: 'stream_event', event: { type: 'message_stop' } };
  const input = { file_path: path.join(q.options.cwd, 'a.txt'), old_string: 'hello', new_string: 'bye\nnow' };
  const a2 = stampRow('assistant', id, { id: 'm1', model: 'claude-opus-5', content: [{ type: 'tool_use', id: 'toolu_' + id, name: 'Edit', input }], usage, stop_reason: 'tool_use' });
  yield a2; save(id, a2);
  let allowed = { behavior: 'allow' };
  if (approval) allowed = await q.options.canUseTool('Edit', input, { requestId: 'req-' + id, toolUseID: 'toolu_' + id, title: 'Edit a.txt', signal: new AbortController().signal });
  const r1 = stampRow('user', id, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_' + id, content: 'edited', is_error: allowed.behavior !== 'allow' }] });
  yield r1; save(id, r1);
  if (questionFixture) {
    const { questions, answered } = questionFixture;
    const toolUseID = 'ask-' + message.uuid;
    const request = { requestId: 'request-' + toolUseID, toolUseID, signal: new AbortController().signal };
    const response = await q.options.canUseTool('AskUserQuestion', { questions }, request);
    answered.resolve(response);
    const answer = stampRow('user', id, { content: [{ type: 'tool_result', tool_use_id: toolUseID, content: 'answered', is_error: response.behavior !== 'allow' }] });
    yield answer; save(id, answer);
  }
  const a3 = stampRow('assistant', id, { id: 'm2', model: 'claude-opus-5', content: [{ type: 'text', text: 'Done' }], usage, stop_reason: 'end_turn' });
  yield a3; save(id, a3);
  yield { ...base, type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.125 } };
  yield { ...base, type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', uuid: randomUUID(), user_message_uuid: message.uuid, result: 'Done', usage, duration_ms: 1000, modelUsage: { 'claude-opus-5': { contextWindow: 1000 } } };
};

const DEVICE = 'device-test';
function makeSession(device = DEVICE) {
  const events = [];
  const client = Object.assign(new EventEmitter(), { readyState: 1, ping(data) { setImmediate(() => client.emit('pong', data)); }, close() {},
    send(raw, options, done) { events.push(JSON.parse(raw)); (typeof options === 'function' ? options : done)?.(); } });
  const s = new Session(client, device);
  s.mode = 'chat'; s.visible = true;
  return { s, events, last: t => events.findLast(e => e.t === t) };
}
const until = async (check, ms = 4000) => { const end = Date.now() + ms; for (;;) { const v = await check(); if (v) return v; if (Date.now() > end) throw new Error('timeout ' + check); await new Promise(r => setTimeout(r, 10)); } };
const attach = (v, windowId, threadId, extra = {}) => v.s.attach({ id: 'claude', windowId, threadId, ...extra });
const upload = (sel, file, data, type) => { const id = randomUUID(), root = path.join(home, 'up'); fs.mkdirSync(path.join(root, id), { recursive: true });
  const p = path.join(root, id, file); fs.writeFileSync(p, data); registerUpload(root, id, { path: p, name: file, size: data.length, type, deviceId: DEVICE, sel, complete: true, pending: false }); return id; };

let A;
test('new session: image upload/remove, native image block, uploads consumed on receipt, per-project choice inherited', async () => {
  const v = makeSession();
  await attach(v, project, '', { newSession: true });
  assert.equal(v.last('attached').capabilities.attachments, true);
  const sel = v.s.selectionKey();
  const drop = upload(sel, 'drop.png', Buffer.from(PNG, 'base64'), 'image/png');
  const keep = upload(sel, 'keep.png', Buffer.from(PNG, 'base64'), 'image/png');
  for (const id of [drop, keep]) await v.s.handle({ t: 'image', uploadId: id, sel });
  assert.equal(v.last('attachments').list.length, 2);
  await v.s.handle({ t: 'removeAttachment', id: drop, sel });
  assert.deepEqual(v.last('attachments').list.map(x => x.id), [keep]);
  assert.equal(uploads.has(drop), false);
  await v.s.handle({ t: 'openMenu', kind: 'model', requestId: 1, sel });
  assert.deepEqual(v.last('menu').items.map(x => x.label), ['默认模型', 'Opus', 'Sonnet']);
  const probe = queries.at(-1);
  assert.equal(probe.closed, true); assert.equal(probe.sent.length, 0);
  assert.deepEqual([probe.options.persistSession, probe.options.strictMcpConfig, probe.options.settings.disableAllHooks, probe.options.pathToClaudeCodeExecutable], [false, true, true, '/fake/protected-launcher']);
  await v.s.handle({ t: 'pickMenu', kind: 'model', label: 'Opus', sel, requestId: 2 });
  await v.s.handle({ t: 'pickMenu', kind: 'permission', label: '计划模式', sel, requestId: 3 });
  assert.deepEqual(claudeSettings.get(project), { model: 'opus', mode: 'plan' });
  hold = Promise.withResolvers();
  await v.s.handle({ t: 'send', text: 'look', requestId: 'r1', draft: 'look', sel });
  const sent = await until(() => v.last('sent'));
  A = v.s.threadId;
  assert.deepEqual([sent.materializedFrom, sent.consumedUploadIds, sent.sel], [sel, [keep], v.s.selectionKey()]);
  const q = queries.at(-1);
  assert.deepEqual(q.sent[0].message.content, [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]);
  assert.deepEqual([q.options.model, q.options.permissionMode, q.options.sessionId], ['opus', 'plan', A]);
  assert.deepEqual(claudeSettings.get(A), { model: 'opus', mode: 'plan' });
  const busy = await until(() => v.events.findLast(e => e.t === 'chat' && e.chat.busy && e.chat.items.some(i => i.live && i.t === 'Wor'))?.chat);
  const human = busy.items.find(i => i.k === 'human');
  assert.equal(human.i, sent.messageId); assert.match(human.images[0], /^chat-image:/);
  assert.equal(busy.permission, '计划模式'); assert.equal(busy.model, 'Opus');
  // live change applies to the running turn
  await v.s.handle({ t: 'pickMenu', kind: 'permission', label: '自动接受编辑', sel: v.s.selectionKey(), requestId: 4 });
  assert.deepEqual(q.calls, [['mode', 'acceptEdits']]);
  hold.resolve(); hold = null;
  const done = await until(() => { const c = v.last('chat')?.chat; return c && !c.busy && c.items.some(i => i.t === 'Done') && c; });
  assert.equal(done.items.filter(i => i.k === 'human').length, 1);
  assert.equal(done.items.filter(i => i.t === 'Done').length, 1);
  const tool = done.items.find(i => i.k === 'tool');
  assert.deepEqual([tool.lazy, tool.details, tool.add, tool.del, tool.status, tool.output], [true, false, 2, 1, 'completed', undefined]);
  assert.deepEqual([done.context.used, done.context.limit, done.context.pct], [100, 1000, 10]);
  assert.ok(done.items.every(i => Number.isFinite(i.order)));
  assert.equal(done.performance.unit, 'tokens');
  emptyUsage = true;
  try {
    await v.s.handle({ t: 'usage', sel: v.s.selectionKey() });
    const fallback = v.events.findLast(frame => frame.t === 'usage' && frame.accountQuota)?.accountQuota;
    assert.equal(fallback.source, 'claude-sdk/rate_limit_event');
    assert.equal(fallback.lastGood, true);
    assert.equal(fallback.buckets[0].pct, 12.5);
  } finally { emptyUsage = false; }
  v.s.dispose();
});

test('historical images, tool details, changes, slash commands, usage, refresh, menu state', async () => {
  const v = makeSession();
  await attach(v, project, A);
  const sel = v.s.selectionKey(), chat = v.last('chat').chat;
  assert.match(chat.items.find(i => i.k === 'human').images[0], /^chat-image:/);
  const id = chat.items.find(i => i.k === 'tool').i;
  await v.s.handle({ t: 'toolDetails', sel, i: id, open: true });
  const open = v.last('chat').chat.items.find(i => i.i === id);
  assert.deepEqual([open.output, open.diff], ['edited', [['-', 'hello'], ['+', 'bye'], ['+', 'now']]]);
  await v.s.handle({ t: 'changes', sel });
  assert.deepEqual(v.last('changes').files, [{ name: 'a.txt', add: 2, del: 1 }]);
  await v.s.handle({ t: 'mentionQuery', q: '', trigger: '/', seq: 3, sel });
  assert.deepEqual(v.last('mentions').rows.map(r => r.label), ['/compact', '/review', '/extra']);
  await v.s.handle({ t: 'usage', sel });
  assert.equal(v.events.findLast(frame => frame.t === 'usage' && frame.context).context.pct, 10);
  const quota = v.events.findLast(frame => frame.t === 'usage' && frame.accountQuota).accountQuota;
  assert.equal(quota.source, 'claude-sdk/get_usage');
  assert.equal(quota.entitlement, 'max');
  assert.equal(quota.buckets[0].pct, 0);
  assert.equal(quota.buckets[0].resetAt, null);
  assert.deepEqual(queries.at(-1).calls, [['get_usage', { skipBehaviors: true }]]);
  assert.deepEqual(queries.at(-1).sent, []);
  await v.s.handle({ t: 'openMenu', kind: 'permission', requestId: 5, sel });
  assert.deepEqual(v.last('menu').items.map(x => [x.label, x.checked]), [['手动审批', false], ['自动接受编辑', true], ['计划模式', false], ['自动审批', false], ['沿用原生设置', false]]);
  await v.s.handle({ t: 'refresh', sel });
  v.s.dispose();
});

test('files: open and save stay in the native project, symlinks and absolute paths outside are rejected', async () => {
  const v = makeSession();
  await attach(v, project, A);
  const sel = v.s.selectionKey();
  await v.s.handle({ t: 'file', path: 'a.txt', requestId: 'f1', sel });
  const file = await until(() => v.events.findLast(e => e.t === 'file' && e.requestId === 'f1' && !e.loading));
  assert.equal(file.error, undefined, file.error); assert.equal(file.root, project);
  for (const p of [outside, 'link.txt', '../outside.txt']) {
    await v.s.handle({ t: 'file', path: p, requestId: 'x' + p, sel });
    assert.match(v.events.findLast(e => e.t === 'file' && e.requestId === 'x' + p && !e.loading).error, /当前项目/);
    await assert.rejects(v.s.handle({ t: 'saveFile', path: p, text: 'no', requestId: 'y', sel }), /当前项目/);
  }
  await v.s.handle({ t: 'saveFile', path: 'a.txt', text: 'saved', root: project, requestId: 's1', sel, expected_sha256: file.sha256 });
  assert.equal(v.last('saved').ok, true); assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'saved');
  await assert.rejects(v.s.handle({ t: 'saveFile', path: 'a.txt', text: 'x', root: other, requestId: 's2', sel }), /来源项目/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'secret');
  v.s.dispose();
});

test('uploads: other device, other conversation and fake image bytes are rejected before submit', async () => {
  const v = makeSession();
  await attach(v, project, A);
  const sel = v.s.selectionKey(), n = queries.length;
  const wrong = upload('claude|' + other + '|', 'w.png', Buffer.from(PNG, 'base64'), 'image/png');
  await assert.rejects(v.s.handle({ t: 'image', uploadId: wrong, sel }), /不匹配/);
  const v2 = makeSession('device-2');
  await attach(v2, project, A);
  const mine = upload(sel, 'm.png', Buffer.from(PNG, 'base64'), 'image/png');
  await assert.rejects(v2.s.handle({ t: 'image', uploadId: mine, sel }), /失效/);
  const fake = upload(sel, 'fake.png', Buffer.from('not an image'), 'image/png');
  await v.s.handle({ t: 'image', uploadId: fake, sel });
  await assert.rejects(v.s.handle({ t: 'send', text: '', requestId: 'r', sel }), /有效的/);
  assert.equal(queries.length, n);
  await v.s.handle({ t: 'removeAttachment', id: fake, sel });
  v.s.dispose(); v2.s.dispose();
});

test('image-only prompt is accepted, approval shows the diff and is confirmed by the native result', async () => {
  const v = makeSession();
  await attach(v, project, A);
  const sel = v.s.selectionKey();
  const id = upload(sel, 'only.png', Buffer.from(PNG, 'base64'), 'image/png');
  await v.s.handle({ t: 'image', uploadId: id, sel });
  approval = true;
  await v.s.handle({ t: 'send', text: '', requestId: 'r2', sel });
  await until(() => v.events.find(e => e.t === 'sent' && e.requestId === 'r2'));
  const card = await until(() => v.last('chat')?.chat.items.find(i => i.i?.startsWith('permission:')));
  assert.equal(v.last('chat').chat.waiting, 'approval'); assert.match(card.output, /\+bye/);
  const v2 = makeSession('device-2');
  await attach(v2, project, A);
  assert.equal(v2.last('chat').chat.busy, true);
  // The permission request belongs to the active conversation. Either paired device may answer it once.
  const attention = overviewSnapshot('device-2', { win: 'claude', threadId: A }).sessions[0];
  assert.equal(attention.waiting, 'approval');
  assert.equal(attention.waitingText, 'Edit a.txt\n' + path.join(project, 'a.txt'));
  assert.equal(v2.last('chat').chat.items.find(i => i.i?.startsWith('permission:'))?.i, card.i);
  await v2.s.handle({ t: 'click', item: card.i, actionId: 'once', sel: v2.s.selectionKey(), requestId: 'c0' });
  assert.equal(v2.last('clickDone').clicked, true);
  await assert.rejects(v.s.handle({ t: 'click', item: card.i, actionId: 'once', sel, requestId: 'c1' }));
  approval = null;
  await until(() => !v.last('chat').chat.busy);
  v.s.dispose(); v2.s.dispose();
});

test('Claude question projects every prompt and each PWA selection answers the original native request', async () => {
  const view = makeSession();
  const scheduler = new CommandScheduler(view.s, () => true);
  const answered = Promise.withResolvers();
  questionFixture = { answered, questions: [
    { question: 'Choose files?', header: 'Scope', multiSelect: true, options: [{ label: 'Source', description: 'Main files' }, { label: 'Tests' }] },
    { question: 'Run a check?', header: 'Review', allowFreeformInput: false, options: [{ label: 'Yes' }, { label: 'No' }] },
  ] };
  try {
    await attach(view, other, '', { newSession: true });
    await view.s.handle({ t: 'send', text: 'ask fixture', requestId: 'start-question', sel: view.s.selectionKey() });
    const chat = await until(() => view.last('chat')?.chat.waiting === 'question' && view.last('chat').chat);
    const card = chat.items.find(item => item.k === 'opencodeQuestion');
    assert.equal(chat.waitingText, 'Choose files?\nRun a check?');
    assert.equal(card.keep, true);
    assert.deepEqual(card.questions.map(row => [row.multiple, row.custom]), [[true, true], [false, false]]);
    assert.equal(card.questions[0].options[0].description, 'Main files');
    const threadId = view.s.threadId;
    const row = overviewSnapshot(DEVICE, { win: 'claude', threadId }).sessions.find(item => item.threadId === threadId);
    assert.equal(row.waiting, 'q:');
    assert.equal(row.waitingText, chat.waitingText);

    const answers = [['Source', 'Tests', 'README'], ['Yes']];
    scheduler.accept({ t: 'opencodeQuestion', id: card.requestID, requestId: 'pwa-answer', sel: view.s.selectionKey(), answers });
    await scheduler.drain();
    const receipt = view.last('opencodeQuestionDone');
    assert.deepEqual([receipt.requestId, receipt.id, receipt.ok], ['pwa-answer', card.requestID, true]);
    const response = await answered.promise;
    assert.equal(response.behavior, 'allow');
    assert.deepEqual(response.updatedInput.answers, { 'Choose files?': 'Source, Tests, README', 'Run a check?': 'Yes' });
    const done = await until(() => !view.last('chat')?.chat.busy && view.last('chat').chat);
    assert.equal(done.items.some(item => item.k === 'opencodeQuestion'), false);
  } finally {
    questionFixture = null;
    scheduler.retire();
    if (view.s.threadId) await sdk.deleteSession(view.s.threadId);
    view.s.dispose();
  }
});

test('history pages return older rows and historyDone', async () => {
  const id = randomUUID(), rows = [];
  store.set(id, { cwd: project, rows, mtime: Date.now() - 1e6 });
  for (let i = 0; i < 50; i++) { rows.push(stampRow('user', id, { role: 'user', content: 'q' + i })); rows.push(stampRow('assistant', id, { id: 'h' + i, model: 'claude-opus-5', content: [{ type: 'text', text: 'a' + i }], stop_reason: 'end_turn' })); }
  const v = makeSession();
  await attach(v, project, id);
  assert.equal(v.last('chat').chat.items.length, 30); assert.equal(v.last('chat').chat.earlier, true);
  await v.s.handle({ t: 'scrollChat', history: true, requestId: 'h1', sel: v.s.selectionKey() });
  assert.equal(v.last('historyPage').items.length, 60); assert.equal(v.last('historyDone').earlier, true);
  await v.s.handle({ t: 'scrollChat', history: true, requestId: 'h2', sel: v.s.selectionKey() });
  assert.equal(v.last('historyPage').items.length, 10); assert.equal(v.last('historyDone').earlier, false);
  // a foreign window appends
  await new Promise(r => setTimeout(r, 4300));
  rows.push(stampRow('user', id, { role: 'user', content: 'foreign' })); store.get(id).mtime = Date.now();
  await until(() => v.last('chat').chat.items.some(i => i.t === 'foreign'), 9000);
  v.s.dispose();
});

test('overview: phone snapshot includes Claude, task-owner snapshot does not; preview has model/tool/context', async () => {
  await refreshHeadlessOverview();
  await until(() => overviewSnapshot(DEVICE, undefined, null, { headless: true }).sessions.some(s => s.threadId === A));
  assert.ok(!overviewSnapshot(DEVICE).sessions.some(s => s.app === 'claude'));
  const row = overviewSnapshot(DEVICE, undefined, null, { headless: true }).sessions.find(s => s.threadId === A);
  assert.deepEqual([row.busy, row.run.status, row.windowId], [false, 'completed', project]);
  const p = await overviewPreview(DEVICE, { win: 'claude', windowId: project, threadId: A });
  assert.deepEqual([p.available, p.last, p.context.pct, p.tools.at(-1).state], [true, 'Done', 10, 'done']);
  assert.equal(p.model, 'Opus');
});

test('management: list, rename, archive, delete with native read-back', async () => {
  const v = makeSession();
  await attach(v, project, A);
  await v.s.handle({ t: 'agents', sel: v.s.selectionKey() });
  assert.ok(v.last('agents').list.some(r => r.id === A));
  await v.s.handle({ t: 'sessionActions', id: A, requestId: 1 });
  assert.deepEqual(v.last('sessionActions').actions, ['rename', 'archive', 'delete']);
  await v.s.handle({ t: 'sessionManage', id: A, action: 'rename', name: 'New name' });
  assert.equal(store.get(A).customTitle, 'New name'); assert.equal(v.last('agents').list.find(r => r.id === A).title, 'New name');
  await assert.rejects(v.s.handle({ t: 'sessionManage', id: A, action: 'rename', name: ' ' }), /不能为空/);
  claudeCode.readAgents = async () => ({ state: 'ready', rows: [{ cwd: project, kind: 'interactive', sessionId: A }] });
  await assert.rejects(v.s.handle({ t: 'sessionManage', id: A, action: 'rename', name: 'X' }), /正在运行|其他/);
  claudeCode.readAgents = async () => ({ state: 'ready', rows: [] });
  const gone = [...store.keys()].find(id => id !== A);
  await manageOverviewSession(DEVICE, { computer: computerId(), win: 'claude', windowId: project, threadId: gone, action: 'archive' });
  assert.equal(store.get(gone).archived, true); assert.equal(readLibrary().claude[gone].archived, true);
  store.get(gone).archived = false; await refreshHeadlessOverview();
  assert.equal(readLibrary().claude[gone].archived, false);
  await manageOverviewSession(DEVICE, { computer: computerId(), win: 'claude', windowId: project, threadId: gone, action: 'delete' });
  assert.equal(store.has(gone), false);
  v.s.dispose();
});

test('Task Adapter contract: text prompt, manual approval, no PWA settings', async () => {
  const task = getTaskAdapter('claude'), signals = [];
  const unsub = task.subscribeSignals({}, e => signals.push(e));
  const ctx = { device: DEVICE, auth: { scope: 'ra:read ra:control', allowSession: () => true }, operationId: 'o', idempotencyKey: randomUUID() };
  const opId = randomUUID(), binding = { app: 'claude', transportId: 'claude:agent-sdk', deviceId: DEVICE, projectPath: project, threadId: A, nativeSessionId: A };
  const result = await task.send(binding, { operation_id: opId, message: 'task text', created_session: undefined }, { ...ctx, taskId: opId }).catch(e => e);
  if (result instanceof Error) throw result;
  assert.equal(result.outcome, 'submitted', String(result.reason || result));
  const q = queries.at(-1);
  // The session model chosen in the PWA is shared with MCP sends to the same session (C12), so only content and approval are fixed here.
  assert.deepEqual([q.sent[0].message.content, q.options.permissionMode], ['task text', 'default']);
  const t = claudeCode.find(binding, opId, opId);
  await until(() => t.snapshot().state === 'completed');
  assert.ok(signals.every(s => s.nativeMessageId === opId)); assert.ok(signals.at(-1).terminal);
  unsub();
});

test('native mode omits permissionMode; unselected session stays manual', async () => {
  const v = makeSession();
  await attach(v, other, '', { newSession: true });
  await v.s.handle({ t: 'send', text: 'a', requestId: 'n1', sel: v.s.selectionKey() });
  await until(() => v.events.find(e => e.t === 'sent' && e.requestId === 'n1'));
  assert.equal(queries.at(-1).options.permissionMode, 'default');
  await until(() => !v.last('chat').chat.busy);
  await v.s.handle({ t: 'pickMenu', kind: 'permission', label: '沿用原生设置', sel: v.s.selectionKey() });
  await v.s.handle({ t: 'send', text: 'b', requestId: 'n2', sel: v.s.selectionKey() });
  await until(() => v.events.find(e => e.t === 'sent' && e.requestId === 'n2'));
  assert.equal('permissionMode' in queries.at(-1).options, false);
  await until(() => !v.last('chat').chat.busy);
  v.s.dispose();
});

test('transcript projection: meta rows hidden, commands unwrapped, interrupts, remote file image URLs rejected, parallel tools merged', () => {
  const id = 's', rows = T.transcriptRows([
    stampRow('user', id, { content: 'hidden' }, { is_meta: true }),
    stampRow('user', id, { content: '<command-name>/compact</command-name><command-args>x</command-args>' }),
    stampRow('assistant', id, { id: 'p', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }] }),
    stampRow('user', id, { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'one' }] }),
    stampRow('assistant', id, { id: 'p', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } }] }),
    stampRow('user', id, { content: [{ type: 'image', source: { type: 'url', url: 'file:///etc/passwd' } }, { type: 'text', text: 'see' }] }),
    stampRow('user', id, { content: '[Request interrupted by user]' })]);
  const { items } = T.chatItems(rows, { tools: new Set(['t1']) });
  assert.deepEqual(items.filter(i => i.k === 'human').map(i => [i.t, i.images]), [['/compact x', undefined], ['[图片]\nsee', undefined]]);
  assert.deepEqual(items.filter(i => i.k === 'tool').map(i => [i.i, i.status, i.output]), [['t1', 'completed', 'one'], ['t2', 'error', undefined]]);
  assert.equal(items.at(-1).t, '已停止'); assert.equal(T.lastRun(rows).status, 'stopped');
  assert.equal(new Set(items.map(i => i.i)).size, items.length);
});
test.after(() => setTimeout(() => process.exit(process.exitCode), 200).unref());

test('PWA document upload sends an official PDF block and keeps invalid attachments pending', async () => {
  const view = makeSession();
  await attach(view, project, undefined, { newSession: true });
  const sel = view.s.selectionKey();
  const { updateUpload } = await load('lib/uploads.mjs');
  const pending = (name, bytes) => {
    const id = upload(sel, name, bytes);
    updateUpload(uploads.get(id), { pending: true });
    return id;
  };
  try {
    const fake = pending('invalid.pdf', Buffer.from('invalid pdf content'));
    const before = queries.length;
    await assert.rejects(view.s.handle({ t: 'send', text: '', requestId: 'reject-pdf', sel }), /有效的 PDF 上传/);
    assert.equal(queries.length, before);
    assert.equal(uploads.get(fake).pending, true);
    await view.s.handle({ t: 'removeAttachment', id: fake, sel });

    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> >>',
    ];
    let document = '%PDF-1.7\n';
    const entries = ['0000000000 65535 f \n'];
    for (const [index, value] of objects.entries()) {
      entries.push(String(document.length).padStart(10, '0') + ' 00000 n \n');
      document += (index + 1) + ' 0 obj\n' + value + '\nendobj\n';
    }
    const xref = document.length;
    document += 'xref\n0 ' + entries.length + '\n' + entries.join('') + 'trailer\n<< /Root 1 0 R /Size '
      + entries.length + ' >>\nstartxref\n' + xref + '\n%%EOF\n';
    const bytes = Buffer.from(document);
    const valid = pending('bound.pdf', bytes);
    await view.s.handle({ t: 'send', text: '', requestId: 'send-pdf', sel });
    const sent = await until(() => view.events.find(e => e.t === 'sent' && e.requestId === 'send-pdf'));
    assert.equal(sent.materializedFrom, sel);
    assert.equal(sent.sel, view.s.selectionKey());
    assert.deepEqual(sent.consumedUploadIds, [valid]);
    assert.deepEqual(queries.at(-1).sent[0].message.content, [{ type: 'document', title: 'bound.pdf',
      source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } }]);
    assert.equal(uploads.get(valid).pending, false);
    await until(() => view.last('chat')?.chat && !view.last('chat').chat.busy);
  } finally { view.s.dispose(); }
});

test('PWA Claude stop forwards one interrupt for the current SDK turn', async () => {
  const v = makeSession();
  await attach(v, project, '', { newSession: true });
  const gate = hold = Promise.withResolvers();
  try {
    await v.s.handle({ t: 'send', text: 'hold for stop', requestId: 'pwa-stop-send', sel: v.s.selectionKey() });
    await until(() => v.last('sent'));
    const q = queries.at(-1), sel = v.s.selectionKey();
    await assert.rejects(v.s.handle({ t: 'stop', sel: 'stale', requestId: 'stale' }), /会话已切换/);
    assert.deepEqual(q.calls, []);
    await v.s.handle({ t: 'stop', sel, requestId: 'current' });
    assert.deepEqual(q.calls, [['interrupt']]);
  } finally {
    gate.resolve();
    hold = null;
    v.s.dispose();
  }
});


for (const connected of [true, false]) test(connected
  ? 'Fusion Claude first PWA turn uses the SDK channel across isolated loopback'
  : 'Fusion Claude reports raw connection refusal before consuming the first user prompt', async () => {
  const { fusionState, fusionProject, newFusionRun } = await load('server/fusion/state.mjs');
  fusionState.initialize();
  const id = randomUUID(), projectRef = fusionProject(project);
  const main = { id: randomUUID(), role: 'main', app: 'claude', windowId: 'claude', threadId: id,
    project: projectRef, nativeProject: { reserved: true } };
  const model = { app: 'claude', model: 'opus', effort: '', windowId: 'claude', bindingId: main.id };
  const run = fusionState.create({ ...newFusionRun(DEVICE, projectRef, model), main: model, bindings: [main] });
  const v = makeSession();
  const { FusionRunner }=await load('server/fusion/runner.mjs');
  const runner=new FusionRunner(run);
  if (!connected) controllerStatus = [{ name: 'ra-fusion', status: 'failed',
    error: 'TypeError dialing http://127.0.0.1:37685/fixture (ECONNREFUSED)' }];
  v.s.fusionWorker=()=>runner;
  const from=queries.length;
  const previous = script;
  script = async function* (q, threadId, message) {
    store.set(threadId, { cwd: q.options.cwd, rows: [], mtime: Date.now() });
    save(threadId, { ...stampRow('user', threadId, message.message), uuid: message.uuid });
    yield { type: 'user', session_id: threadId, isReplay: true, uuid: message.uuid, message: message.message };
    yield { type: 'result', subtype: 'success', session_id: threadId, user_message_uuid: message.uuid,
      is_error: false, terminal_reason: 'completed', uuid: randomUUID(), result: 'Fusion answer' };
  };
  try {
    await attach(v, project, id);
    assert.equal(v.last('attached').threadId, id);
    assert.equal(v.last('attached').ready, true);
    assert.equal(store.has(id), false);
    assert.equal(v.s.fusionRun?.id, run.id);
    const send = v.s.handle({ t: 'send', text: 'isolated Fusion first turn', requestId: randomUUID(), sel: v.s.selectionKey() });
    if (!connected) {
      await assert.rejects(send, /ra-fusion.*ECONNREFUSED/);
      assert.equal(v.last('sent'), undefined);
      assert(!store.has(id));
      assert.equal(claudeCode.busy(id), false);
      assert.deepEqual(queries.findLast(query => query.options.sessionId === id).sent, []);
      return;
    }
    await send;
    assert.equal(v.last('sendFailed'),undefined);
    assert((await until(() => v.last('sent'))).messageId);
    const context=runner.controller.context;
    const q = queries.findLast(query => query.options.sessionId === id);
    assert.equal(q.options.strictMcpConfig, true);
    const server = q.options.mcpServers['ra-fusion'];
    assert.equal(server.type, 'sdk');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'protected-cli-fixture', version: '1' });
    await server.instance.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['ra_fusion', 'ra_fusion_read']);
    } finally { await client.close(); }
    assert.equal(q.options.systemPrompt.append, context.controller.instructions);
    assert(!queries.slice(from).some(query=>query.options.persistSession===false&&query.options.mcpServers));
    assert.equal(q.options.model, 'opus');
    assert.equal(context.native.reserved, false);
    await until(() => !claudeCode.busy(id));
  } finally {
    script = previous;
    v.s.dispose();
    await runner.dispose();
    controllerStatus = undefined;
    fusionState.commit(run, next => { next.removedAt = Date.now(); });
  }
});
