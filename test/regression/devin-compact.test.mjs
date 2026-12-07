import { internalMcpPacket, nativeOperationResult } from './fixtures/internal-mcp.mjs';
import { taskWrites } from '../../server/integrations/ra-mcp/result-view.mjs';
import { rendererTiming } from '../../server/task-timing.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
const load = relative => import(pathToFileURL(path.join(process.env.CANDIDATE, relative)).href);

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(home.startsWith(import.meta.dirname + '/.test-'));
const root = fs.mkdtempSync(path.join(home, 'project-'));
const app = 'devin', windowId = 'fixture-devin-window', ws = 'ws://fixture/devin';
const rows = new Map(), created = new Set(), cleaned = [], writes = [];
const symbol = Symbol.for('ra.stage6.devin.fixture');
let device, stages, serial = 0, turnSerial = 0;
const address = thread_id => ({ app, window_id: windowId, thread_id });
const touches = kind => writes.filter(row => row.kind === kind);
const taskFiles = () => fs.readdirSync(path.join(home, '.agent-remote/ra-mcp-tasks-v1'))
  .filter(file => file.endsWith('.json')).map(file => JSON.parse(fs.readFileSync(path.join(home, '.agent-remote/ra-mcp-tasks-v1', file))));

function session(runtime = 'shared-acp', provider = 'devin-cli') {
  const id = 'acp/' + provider + '/fixture-' + ++serial;
  const row = { app, windowId, threadId: id, workspace: root, host: '', busy: false, waiting: '', statusKnown: true,
    runtime, provider, human: [], assistant: [], queue: [], active: false, terminal: null, model: 'fixture-model' };
  rows.set(id, row);
  created.add(id);
  return row;
}

function user(row, prompt, receipt = 'acp' + (row.human.length + row.assistant.length)) {
  assert(created.has(row.threadId));
  row.human.push({ k: 'human', i: receipt, t: prompt });
  row.active = row.busy = true;
  row.turnId = ++turnSerial;
  row.terminal = null;
  row.requestKey = 'outgoing-prompt-' + row.turnId;
  row.pending = null;
  return receipt;
}

function terminal(row, state, text) {
  row.busy = row.active = false;
  row.terminal = { status: state, ...(state === 'failed' ? { error: 'fixture native failure' } : {}) };
  if (row.transcript) {
    row.transcript.promptInFlight = false;
    if (state === 'completed') {
      row.transcript.turnStats[row.turnId] = { cause: 'complete' };
      row.transcript.lastPromptStopReason = 'end_turn';
    }
    if (text) {
      row.assistant.push({ k: 'assistant', i: 'acp' + row.transcript.messages.length, t: text });
      row.transcript.messages.push(nativeTranscriptMessage('agent_message', text));
    }
  } else if (text) row.assistant.push({ k: 'assistant', i: 'acp' + (row.human.length + row.assistant.length), t: text });
}
const viewContext = row => row && ({ app, threadId: row.threadId, provider: row.provider, cwd: stages?.nativeProject || root, host: '',
  roots: [{ root, host: '' }] });
function profile(row) {
  if (stages.profileMissing) return null;
  const action = (available, supported = available) => ({ available, supported,
    status: available ? 'supported' : supported ? 'temporarily_unavailable' : 'unsupported', reason: '' });
  return { provider: row.provider, runtime: row.runtime, turnId: row.turnId ?? null,
    queue: action(!stages.queueDisabled, !stages.queueDisabled), queueNow: action(!!row.queue.length || !stages.queueDisabled),
    steer: action(row.runtime !== 'legacy-acp' && !stages.steerDisabled),
    cancel: action(row.active && row.provider === 'devin-cli', row.provider === 'devin-cli'),
    questions: action(row.provider === 'devin-cli') };
}
function observation(row) {
  const human = row.human.at(-1);
  if (!human) return null;
  return { thread: row.threadId, providerId: row.provider, turnId: row.turnId, active: row.active, terminal: row.terminal,
    human: { i: human.i, t: human.t }, request: row.active ? {
      key: row.requestKey, id: row.turnId, direction: 'outgoing_prompt', prompt: human.t, turnId: row.turnId,
    } : null,
    pending: row.pending ? [row.pending.raw] : [], replyId: row.assistant.at(-1)?.i, reply: row.assistant.at(-1)?.t || '' };
}
function requestState(row) {
  const result = observation(row);
  return { questions: { requests: row.pending ? [row.pending.projected] : [] },
    permissions: { thread: result.thread, providerId: result.providerId, turnId: result.turnId, human: result.human,
      active: !!row.pending && row.active, pendingCount: row.pending ? 1 : 0,
      entries: row.pending?.permission ? [row.pending.permission] : [] } };
}

const settingReceipt = row => ({ context: viewContext(row),
  snapshot: { configId: 'fixture-acp-model', currentValue: row.model },
  menu: { model: row.model, items: ['fixture-model', 'replacement'].map(id => ({ id, label: id, checked: id === row.model })) },
});

function nativeTranscriptMessage(kind, text, { timestamp, clientMessageId } = {}) {
  return { kind, content: [{ content: { type: 'text', text }, _meta: {
    ...(timestamp && { 'cognition.ai/timestamp': new Date(timestamp).toISOString() }),
    ...(clientMessageId && { 'cognition.ai/clientMessageId': clientMessageId }),
  } }] };
}

function loadedTranscript(row, messages) {
  row.transcript = { messages, sessionInfo: { cwd: row.workspace }, loadStatus: 'replayed',
    lastKnownTranscriptSummary: { count: messages.length }, optimisticMessages: [],
    pendingPrompts: 0, promptInFlight: false, turnStats: {} };
}

function evaluateTranscript(row, expression) {
  const native = {
    sharedAcpEngine: { peekSession(id) {
      assert.equal(id, 'devin-' + row.threadId);
      return { store: { getState: () => row.transcript }, pendingRequests: new Map() };
    } },
    isKnownSession: () => true,
    getSessionRow: () => null,
    sessionProviderId: () => 'devin-cli',
    sessionTitle: () => 'fixture',
    sessionCwdOf: () => row.workspace,
    sessionConfigOptions: () => [],
  };
  return vm.runInNewContext(expression, {
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    window: { __remoteAgentDevinNative: native },
  });
}

const devinPageSource = fs.readFileSync(path.join(process.env.CANDIDATE, 'server/drivers/devin/page/devin.js'), 'utf8');
test('a Devin renderer with an empty transcript and an uninitialised directory remains readable', () => {
  const chatSource = fs.readFileSync(path.join(process.env.CANDIDATE, 'server/drivers/shared/page/chat-extract.js'), 'utf8');
  const historyProbe = chatSource.slice(0, chatSource.indexOf('    const panel =')) + '    return devinPage;\n  };';
  const window = {};
  const native = vm.runInNewContext(devinPageSource + historyProbe
    + '\n({ extract, devinMessages, devinSessions })', {
    window, ITEM_SEL: '[data-fixture]', doc: { querySelectorAll: () => [] }, remoteContext: null, devinLog: () => ({}),
    rendererFiberProps: () => [{ sessionId: 'acp/devin-cli/empty' }],
  });
  assert.equal(native.devinSessions().length, 0);
  window.__remoteAgentDevinNative = {
    listedSessions: () => [null, {}],
    sharedAcpEngine: { peekSession: () => ({ store: { getState: () => ({}) } }) },
  };
  assert.equal(native.devinSessions().length, 0);
  assert.equal(native.devinMessages('acp/devin-cli/empty').length, 0);
  assert.equal(native.extract(), null);
});

const rendererSource = devinPageSource.slice(devinPageSource.indexOf('  const devinSharedSendControl ='),
  devinPageSource.indexOf('  const devinNativeQuestionText ='));

function runRendererSubmit(row, doc, submit) {
  const store = {};
  const editor = {};
  const button = {
    get disabled() { return !!stages.submitDisabled || elapsed < (stages.enableControlAt || 0); },
    getAttribute(name) {
      if (name === 'aria-label') return 'Send';
      if (name === 'aria-disabled' && elapsed < (stages.enableAriaAt || 0)) return 'true';
      return null;
    },
  };
  const start = Date.now();
  let elapsed = 0;
  const timers = stages.deterministicComposer ? callback => { elapsed += 25; queueMicrotask(callback); } : setTimeout;
  const view = vm.runInNewContext('(() => {' + rendererSource + '\nreturn { devinSubmitComposer, devinComposerObservation }; })()', {
    taskTiming: rendererTiming(),
    window: {}, setTimeout: timers, performance: { now: () => stages.deterministicComposer ? elapsed : (Date.now() - start) * 10 },
    document: {}, doc: { querySelectorAll: () => [button] },
    activeThread: () => row.threadId, devinSessionRecord: () => row,
    devinLegacy: () => null, devinLegacyCli: () => false,
    devinNativeSubmission: () => ({ el: editor, session: { store }, props: { onSubmit: submit } }),
    composerTarget: () => editor, composerDraft: () => row.draft, composerSlate: el => stages.committedSlate && el === editor,
    attachmentRows: () => [],
    vis: () => true, inItem: () => false, nativeLabel: (actual, label) => actual === label,
    devinContextValues: () => [{ store }],
    devinCommittedFibers: () => [{ memoizedProps: {
      checkAndSubmit: () => {}, isInputEmpty: !!stages.inputCommitPending, submitDisabled: !!stages.submitDisabled || elapsed < (stages.enableControlAt || 0),
    } }],
  });
  row.readComposerObservation = requestId => view.devinComposerObservation(row.threadId, requestId);
  return view.devinSubmitComposer(row.threadId, { ...doc, submit: true });
}

test('Devin waits briefly for a disabled Send on the exact committed draft and invokes it once', async () => {
  stages = { deterministicComposer: true, committedSlate: true, enableControlAt: 1500 };
  const row = { threadId: 'acp/devin-cli/delayed-control', draft: 'RA_V568_DEVIN_DISABLED_CONTROL' };
  let calls = 0;
  const result = await runRendererSubmit(row, { requestId: 'delayed-native-control', draftText: row.draft, imageCount: 0 },
    () => { calls++; });
  assert.equal(calls, 1);
  assert.equal(result.submission.handler, 'onSubmit');
  assert.equal(result.submission.failure_reason, undefined);
  assert.equal(row.draft, 'RA_V568_DEVIN_DISABLED_CONTROL');
});

test('Devin shared ACP waits for aria-disabled after the original two-second window without double submission', async () => {
  stages = { deterministicComposer: true, committedSlate: true, enableAriaAt: 2750 };
  const row = { threadId: 'acp/devin-cli/obtainable-agenda', draft: 'Fixture approval prompt' };
  let calls = 0;
  const result = await runRendererSubmit(row, { requestId: 'v569-disabled-send', draftText: row.draft, imageCount: 0 },
    () => { calls++; });
  assert.equal(result.submission.disabled_by, 'aria_disabled');
  assert.equal(result.submission.handler, 'onSubmit');
  assert.equal(result.submission.failure_reason, undefined);
  assert.equal(calls, 1);
});

const escapedPrompt = value => value.replace(/`/g, String.fromCharCode(92, 96));

function nativeSource(row) {
  return { cdp: { wsUrl: stages.socket || ws, async evaluate(expression) {
    const tail = expression.slice(expression.lastIndexOf('\n})'));
    const info = tail.match(/\.nativeSessionInfo\((["'])devin\1, "([^"]+)", '([^']+)'(?:, ("[^"]+"))?\)/);
    if (info) {
      assert.equal(info[2], row.threadId);
      const kind = info[3];
      if (kind === 'context') return viewContext(row);
      if (kind === 'devinActions') return profile(row);
      if (kind === 'receipt') {
        if (stages.baselineUnavailable) throw Error('Devin 原生会话尚未就绪');
        const submission = info[4] ? row.readComposerObservation?.(JSON.parse(info[4])) : null;
        if (row.transcript) return { ...(row.withholdReceipt ||
          (row.lastReceipt = evaluateTranscript(row, expression))), submission };
        return { thread: row.threadId, draft: row.draft, turnId: row.turnId,
          human: row.human.map(value => ({ ...value })), queued: row.queue.slice(), submission };
      }
      if (kind === 'nativeInteractionState') return requestState(row);
      if (kind === 'cancelState') return observation(row);
    }
    if (tail.includes("'settingsMenu', 'model'")) return settingReceipt(row);
    if (tail.includes("'modelSetting'")) {
      const args = JSON.parse(tail.match(/, 'modelSetting', (\{.*\})\)$/)[1]);
      assert.deepEqual(args, { cwd: root, snapshot: settingReceipt(row).snapshot, value: 'replacement' });
      writes.push({ kind: 'modelSetting', id: row.threadId });
      row.model = args.value;
      return settingReceipt(row);
    }
    const matrix = expression.match(/\n\s+return (\[[^\n]+\])\.map\(id => \[id, h\.nativeSessionInfo\('devin', id, 'devinActions'\)\]\);/);
    if (matrix) return JSON.parse(matrix[1]).map(id => [id, profile(rows.get(id))]);
    if (expression.includes('function readDevinHistoricalReply(')) {
      stages.historicalReads = (stages.historicalReads || 0) + 1;
      return row.transcript ? evaluateTranscript(row, expression) : null;
    }
    if (expression.includes('function readDevinObservation(')) {
      stages.progressReads?.push(this.wsUrl);
      if (stages.replaceDuringRead) stages.socket = 'ws://fixture/devin-replaced';
      return row.transcript && !stages.waitOnSubmit ? evaluateTranscript(row, expression) : observation(row);
    }
    const delivery = expression.match(/\n  return devinQueueDelivery\("([^"]+)", "([^"]+)", true(?:, (\{.*\}))?\)/);
    if (delivery) {
      assert.equal(delivery[1], row.threadId);
      assert.equal(delivery[2], row.deliveryQueueId);
      row.deliveryReads = (row.deliveryReads || 0) + 1;
      if (delivery[3]) return evaluateTranscript(row, expression);
      return vm.runInNewContext(expression, {
        document: { getElementById: () => null, querySelectorAll: () => [] },
        window: { __remoteAgentDevinNative: { sharedAcpEngine: {
          peekSession(id) {
            assert.equal(id, 'devin-' + row.threadId);
            return { store: { getState: () => row.deliveryState } };
          },
        } } },
      });
    }
    const scopedRead = expression.slice(expression.lastIndexOf('  return (async () => {'));
    if (scopedRead.includes('const turn = await desktopTurnReceipt(')) {
      const human = row.human.at(-1);
      return { id: human?.i, threadId: row.threadId, turnId: row.turnId, generationId: row.requestKey,
        user: human?.t, accepted: !!human, current: true, ended: !row.active };
    }
    const action = tail.match(/\.nativeSessionAction\('devin', "([^"]+)", "(queue|submitPrompt)", (\{.*\})\)/)
      || tail.match(/\.nativeSessionAction\('devin', "([^"]+)", '(question|permission|stop)', (\{.*\})\)/);
    if (!action) assert.fail('unexpected CDP expression ' + expression.slice(-260));
    const [, id, kind, raw] = action;
    const doc = JSON.parse(raw);
    assert.equal(id, row.threadId);
    assert(created.has(id));
    writes.push({ kind, id, doc });
    if (kind === 'submitPrompt' || kind === 'queue') {
      if (stages.tracked) assert(taskFiles().some(task => task.thread_id === id
        && task.dispatch_boundary?.phase === 'submitting' && task.dispatch_boundary.request_id === task.task_id));
      const trigger = () => {
        row.composerTriggers = (row.composerTriggers || 0) + 1;
        if (stages.handlerError) throw Error(stages.handlerError);
        return submitToFixture();
      };
      const submitToFixture = () => {
        if (doc.when === 'queue' || stages.queueInstead) {
          const item = { id: stages.nativeQueueId || 'queue-' + randomUUID(), t: row.draft };
          row.queue.push(item);
          return { queueId: item.id, imageCount: 0 };
        }
        if (row.transcript) {
          if (stages.withholdReceipt) row.withholdReceipt = row.lastReceipt;
          const at = Date.now(), index = row.transcript.messages.length;
          const message = nativeTranscriptMessage('user_message', escapedPrompt(row.draft),
            { timestamp: at, clientMessageId: 'native-turn-' + index });
          row.transcript.messages.push(message);
          user(row, escapedPrompt(row.draft), 'acp' + index);
          row.turnId = row.transcript.currentTurnId = 'native-turn-' + index;
          row.transcript.promptInFlight = true;
          row.human.at(-1).sentAt = at;
        } else {
          user(row, stages.echoOverride ?? row.draft);
          if (stages.nextTurn) row.turnId = stages.nextTurn;
          row.human.at(-1).turnId = row.turnId;
        }
        if (stages.ambiguous) user(row, row.draft);
        if (stages.replaceAfterWrite) stages.socket = 'ws://fixture/devin-replaced-after-write';
        if (stages.waitOnSubmit) {
          row.pending = stages.waitOnSubmit(row);
          return (row.finishSubmit = Promise.withResolvers()).promise;
        }
        return true;
      };
      if (stages.realComposer) return runRendererSubmit(row, doc, trigger);
      const submission = { branch: row.runtime === 'legacy-acp' ? 'legacy' : 'shared_acp',
        draft_ready_at: Date.now(), handler_called_at: Date.now(),
        ...(stages.nativeQueueId && { handler: 'onEnqueue' }) };
      row.readComposerObservation = requestId => requestId === doc.requestId ? submission : null;
      return { ...await trigger(), submission };
    }
    if (kind === 'stop') {
      assert.equal(doc.turnId, row.turnId);
      assert.equal(doc.messageId, row.human.at(-1).i);
      if (doc.cancelKey) assert.equal(JSON.parse(doc.cancelKey).request.key, row.requestKey);
      if (row.runtime === 'legacy-acp') terminal(row, 'cancelled');
      return true;
    }
    assert.equal(doc.turnId, row.turnId);
    assert.equal(doc.messageId, row.human.at(-1).i);
    assert.equal(doc.id, row.pending.projected.id);
    if (kind === 'permission') assert.equal(doc.kind, stages.replyKind || 'allow_once');
    if (kind === 'question') assert.equal(doc.questionKey, JSON.stringify(row.pending.projected));
    assert(taskFiles().some(task => task.thread_id === id && task.note === 'native_approval_submit_unconfirmed'));
    row.pending = null;
    if (stages.uncertainReply) return false;
    return { accepted: true };
  } } };
}

const snapshots = async (_id, target, req) => ({ ready: !stages.unavailable, sessions: [...rows.values()]
  .filter(row => (!target || target === app) && (!req || (typeof req === 'string' ? req : req.threadId || row.threadId) === row.threadId)) });
let ui, caps, submitPromptKey;
const deps = {
  validDevice: async id => id === device?.id,
  newRequestId: async () => randomUUID(),
  nativeInfo: async () => ({ targets: stages.unavailable ? [] : [{ app, id: windowId, pageId: stages.targetWindow || windowId, ws: stages.socket || ws }],
    catalogReady: () => !stages.unavailable }),
  snapshot: snapshots,
  capabilities: () => caps,
  projectMatches: (left, right) => left === right,
  readContext: async input => viewContext(rows.get(input.threadId)),
  sourceFor: nativeSource,
  workspaceTrust: async () => stages.untrusted ? { roots: [{ root: stages.untrusted }] } : null,
  windowState: async () => ({ threadId: '', workspace: root, creationReady: !stages?.creationUnavailable, host: '' }),
  routingTarget: async () => stages.noModelPicker ? {} : { model: 'fixture-model', effort: 'medium' },
  desktopRoutingSettings: async row => ({ model: row.model, effort: 'medium', statusKnown: true, busy: row.busy, waiting: row.waiting }),
  readDesktopSetting: async (row, _native, kind) => { assert.equal(kind, 'model'); return settingReceipt(row); },
  prepareView: async (view, row) => assert.equal(view.threadId, row.threadId),
  createOnView: async (_view, task, beforeCreate) => {
    beforeCreate();
    assert(taskFiles().some(row => row.task_id === task.task_id && row.dispatch_boundary.phase === 'creating'));
    const row = session(stages.runtime);
    writes.push({ kind: 'create', id: row.threadId });
    return { window_id: row.windowId, thread_id: row.threadId };
  },
  manageSession: async (_id, row, action) => {
    assert(created.has(row.threadId));
    if (action === 'delete') {
      assert(rows.delete(row.threadId));
      cleaned.push(row.threadId);
    }
    return { actions: ['rename', 'archive', 'delete'], ok: true };
  },
  withSession: async (_id, client, use) => use({
    app, windowId, threadId: '', submitPromptKey,
    selectionKey() { return [app, windowId, this.threadId].join('|'); },
    async attach(req) {
      this.threadId = req.threadId;
      if (this.threadId) this.cdp = nativeSource(rows.get(this.threadId)).cdp;
    },
    async pollChat() {
      client.send(JSON.stringify({ t: 'chat', sel: this.selectionKey(), chat: { queued: rows.get(this.threadId).queue } }));
    },
    async handle(packet) {
      const row = rows.get(this.threadId);
      assert.equal(packet.sel, this.selectionKey());
      if (packet.t === 'send') {
        row.draft = packet.text;
        if (stages.externalEcho) setTimeout(() => row.human.push({ k: 'human', i: 'external-0', t: packet.text }), 15);
        if (stages.inputCommitPending && stages.commitAfterMs)
          setTimeout(() => { stages.inputCommitPending = false; }, stages.commitAfterMs);
        this.sendNativeReceipt = {};
        const now = row.busy && packet.when === 'now';
        const queued = await ui.submitPrompt.call(this, now, row.busy, packet.when, row.busy && !now, [],
          packet, [], packet.text, { cdp: this.cdp, thread: this.threadId });
        client.send(JSON.stringify({ t: 'sent', sel: packet.sel, requestId: packet.requestId, queued, ...this.sendNativeReceipt }));
        return;
      }
      if (packet.t === 'queue') {
        const index = row.queue.findIndex(item => item.id === packet.id);
        assert(index >= 0);
        const item = row.queue[index];
        if (packet.action === 'edit') item.t = packet.text;
        if (['send','remove'].includes(packet.action)) row.queue.splice(index, 1);
        if (packet.action === 'send') return { delivered: true, messageId: user(row, item.t), turnId: row.turnId };
        return { queueId: item.id, text: item.t };
      }
      assert.fail('unexpected control packet ' + packet.t);
    },
  }),
};

globalThis[symbol] = { deps, snapshots, history: async row => ({
  history_status: 'available', messages: [...row.human, ...row.assistant].map(item =>
    ({ id: item.i, role: item.k === 'human' ? 'user' : 'assistant', text: item.t })),
}) };
globalThis.fetch = () => { throw Error('unexpected live network in Devin fixture'); };
globalThis.WebSocket = class { constructor() { throw Error('unexpected live CDP in Devin fixture'); } };
const fx = '[Symbol.for("ra.stage6.devin.fixture")]';
registerHooks({ load(url, context, next) {
  const mod = next(url, context);
  const targets = [
    ['desktop-task-runtime.mjs', 'async function createRealDeps() {', 'return globalThis' + fx + '.deps;'],
    ['/server/overview.mjs', 'export async function mcpOverviewSnapshot(deviceId, app, { threadId, allowSession, rememberStatus = true } = {}) {',
      'return globalThis' + fx + '.snapshots(deviceId, app, { threadId });'],
    ['session-history.mjs', 'export async function readSessionHistory(row, { limit = 30, before, summaryMetadata }) {', 'return globalThis' + fx + '.history(row);'],
  ];
  const patch = targets.find(([suffix]) => url.endsWith(suffix));
  if (!patch) return mod;
  assert(String(mod.source).includes(patch[1]));
  return { ...mod, source: String(mod.source).replace(patch[1], patch[1] + '\n  ' + patch[2]) };
}});
const { addDevice } = await load('lib/auth.mjs');
const { dispatchCompact } = await load('server/integrations/ra-mcp/compact.mjs');
const nativeTaskReceipt = wire => ({ ...nativeOperationResult(readOperationRecord, wire), task_id: wire.task_id });
const { readOperationRecord } = await load('server/integrations/ra-mcp/operation-archive.mjs');
const { initializeDurableTaskDispatch, runTool } = await load('server/integrations/ra-mcp/tools.mjs');
const { getAgent, getTaskAdapter, getFusionProvider } = await load('server/agents/registry.mjs');
const { pendingOutboundEvents, getStoredTask } = await load('server/integrations/ra-mcp/tasks.mjs');
const { dispatchCapacity } = await load('server/agent/dispatch-capacity.mjs');
const { signalNativeTaskChange } = await load('server/agent/task-events.mjs');
const { leaseWindow } = await load('server/window-use.mjs');
const native = await load('server/integrations/ra-mcp/native-apps.mjs');
const { fusionState } = await load('server/fusion/state.mjs');
({ adapter: ui } = await load('server/drivers/devin/ui.mjs'));
({ submitPromptKey } = await load('server/apps/capabilities/window-receipt.mjs'));
caps = getAgent(app).ui.capabilities;
fusionState.initialize();
device = addDevice('Stage 6 Devin fixture', { publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64url') }).device;
const auth = { scope: 'ra:control', allowSession: row => row.workspace === root };
const grant = { device, scope: 'ra:read ra:control', client: 'devin-fixture' };
const otherDevice = addDevice('Step 3 Devin other device', { publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64url') }).device;

async function rpc(side, action, params, caller = grant) {
  // These fixtures exercise the editor transport, including explicit Desktop creation.
  if (params.app === app && ['create_task', 'submit_task'].includes(action)
      && !params.window_id && !params.thread_id && params.session_policy === 'new')
    params = { ...params, window_id: windowId };
  if (side === 'control' && params.operation_id === undefined && params.client_request_id === undefined)
    params = { ...params, client_request_id: randomUUID() };
  if (taskWrites.has(action) || action === 'operation_status') params = { ...params, detail: true };
  const packet = side.startsWith('internal-') ? await internalMcpPacket(runTool, caller, side, action, params)
    : await dispatchCompact(caller, 'ra_' + side, { action, params });
  return { bad: !!packet.isError, value: JSON.parse(packet.content[0].text) };
}
async function good(...args) {
  const { bad, value } = await rpc(...args);
  assert(!bad, args[1] + ' ' + JSON.stringify(value));
  return value;
}
// Assert exact native evidence from the internal fresh read.
const get = task_id => good('internal-read', 'get_task', { task_id });
const submit = (client_request_id, prompt, extra = {}) => good('control', 'submit_task',
  { app, project_path: root, prompt, client_request_id, session_policy: 'new', ...extra });

run('Devin Restricted Mode gives a trust error for creation and send without a native write', async () => {
  stages.untrusted = root;
  stages.creationUnavailable = true;
  const writesBefore = writes.length;
  const { value: creation } = await rpc('control', 'submit_task', {
    app, project_path: root, prompt: 'should not create', client_request_id: 'v569-untrusted-workspace', session_policy: 'new',
  });
  assert.equal(creation.state, 'FAILED');
  assert.equal(creation.result.error, 'native_workspace_untrusted');
  assert.match(creation.result.hint, /信任此工作区/);
  const row = session();
  const { value: send } = await rpc('control', 'send_message', {
    ...address(row.threadId), message: 'should not send', client_request_id: 'v569-untrusted-send',
  });
  assert.equal(send.state, 'FAILED');
  assert.equal(send.error, 'native_workspace_untrusted');
  assert.match(send.hint, /信任此工作区/);
  assert.equal(writes.length, writesBefore);
});
function run(name, work) {
  test(name, async () => {
    stages = { tracked: true };
    try { await work(); }
    finally {
      stages = {};
      for (const threadId of created) {
        await good('control', 'manage_session', { ...address(threadId), action: 'delete' });
        created.delete(threadId);
      }
    }
  });
}
test.after(() => console.log('Deleted fixture-owned sessions:', cleaned.join(', ')));

run('production compact create/start/read/resume preserve ACP receipt, native turn, and result IDs', async () => {
  assert.notEqual(getTaskAdapter(app), getAgent(app).ui.adapter);
  assert.notEqual(getTaskAdapter(app), getFusionProvider(app, 'window'));
  const staged = await good('internal-control', 'create_task', { app, project_path: root, prompt: 'first\nline', session_policy: 'new' });
  assert.equal(touches('create').length, 0);
  const ack = nativeTaskReceipt(await good('internal-control', 'start_task', { task_id: staged.task_id }));
  const row = rows.get(ack.thread_id);
  assert.equal(ack.state, 'ACKNOWLEDGED');
  assert.deepEqual(ack.approval_initialization, { thread_id: ack.thread_id, requested: null, actual: null,
    state: 'native_default', reason: 'native_approval_readback_unconfirmed' });
  assert.equal(ack.native_creation.transport, ws);
  assert.equal(ack.native_message_id, 'acp0');
  assert.equal(ack.native_turn_id, row.turnId);
  row.human[0].t = 'first\n\n\nline';
  assert.equal((await get(ack.task_id)).state, 'RUNNING');
  terminal(row, 'completed', 'EXACT_DEVIN_RESULT');
  const finished = await get(ack.task_id);
  assert.equal(finished.output, 'EXACT_DEVIN_RESULT');
  assert.equal(finished.native_result_id, row.assistant[0].i);
  assert.equal((await good('read','list_sessions',{ app })).sessions[0].thread_id, row.threadId);
  assert.equal((await good('read','read_session',address(row.threadId))).messages[0].id, 'acp0');
  const continued = await good('control','submit_task',{ app, project_path: root, prompt: 'continue', continue_task_id: ack.task_id });
  assert.equal(continued.result.thread_id, row.threadId);
  assert.equal(continued.result.native_message_id, 'acp2');
  terminal(row, 'failed');
  assert.equal((await get(continued.task_id)).state, 'FAILED');
});

run('an explicit unsupported Devin approval mode keeps native defaults and sends once', async () => {
  for (const mode of ['ask', 'approve_for_me']) {
    const before = touches('submitPrompt').length;
    const id = 'approval-explicit-' + mode, prompt = 'use native defaults';
    const value = await submit(id, prompt, { approval_mode: mode });
    const task = nativeTaskReceipt(value);
    // B2 correction: an unconfirmed requested mode must not prevent Devin native submission.
    assert.equal(task.state, 'ACKNOWLEDGED');
    assert.deepEqual(task.approval_initialization, { thread_id: task.thread_id, requested: mode, actual: null,
      state: 'native_default', reason: 'native_approval_mode_unsupported' });
    assert.equal(touches('submitPrompt').length, before + 1);
    assert.equal((await submit(id, prompt, { approval_mode: mode })).task_id, task.task_id);
    assert.equal(touches('submitPrompt').length, before + 1);
    terminal(rows.get(task.thread_id), 'completed', 'native default output');
    assert.equal((await get(task.task_id)).state, 'COMPLETED');
  }
});

run('Devin creates with the native default when a fresh window has no active model', async () => {
  stages.noModelPicker = true;
  const before = touches('submitPrompt').length;
  const task = nativeTaskReceipt(await submit('devin-native-model-default', 'use the native model', { approval_mode: 'ask' }));
  assert.equal(task.state, 'ACKNOWLEDGED');
  assert.equal(task.native_creation.model_unconfirmed, true);
  assert.equal(task.approval_initialization.state, 'native_default');
  terminal(rows.get(task.thread_id), 'completed', 'native default output');
  assert.equal((await get(task.task_id)).state, 'COMPLETED');

  const { bad, value } = await rpc('control', 'submit_task', { app, project_path: root, session_policy: 'new',
    client_request_id: 'devin-explicit-model', prompt: 'verify requested model', model: 'fixture-model' });
  assert(bad);
  const rejected = nativeTaskReceipt(value);
  assert.equal(rejected.state, 'FAILED');
  assert.equal(rejected.error, 'native_task_model_unavailable');
  assert.equal(rejected.native_creation, undefined);
  assert.equal(touches('submitPrompt').length, before + 1);
});

run('legacy ACP queue and queue-now remain distinct from shared ACP steer', async () => {
  stages.tracked = false;
  const legacy = session('legacy-acp');
  user(legacy, 'fixture ongoing');
  const runtime = (await good('read','list_app_capabilities',{ app: 'devin', detail: true, include_sessions: true })).apps.devin;
  assert.equal(runtime.sessions[0].native_actions.runtime, 'legacy-acp');
  assert.equal(runtime.capabilities.queue, true);
  assert.equal(runtime.capabilities.steer, false);
  const before = writes.length;
  await assert.rejects(native.sendNativeMessage(device, { ...address(legacy.threadId), message: 'unavailable', when: 'now', operation_id: randomUUID() },
    auth), { kind: 'unsupported', outcomeUnknown: false });
  assert.equal(writes.length, before);
  const queued = await good('control','send_message',{ ...address(legacy.threadId), message: 'later', when: 'queue' });
  const id = queued.result.native_queue_id;
  assert.equal(id, legacy.queue[0].id);
  assert.equal((await good('read','read_session',{ ...address(legacy.threadId), view: 'queue' })).queued[0].id, id);
  await good('control','queue_action',{ ...address(legacy.threadId), action: 'edit', queue_id: id, text: 'edited' });
  assert.equal(legacy.queue[0].t, 'edited');
  const sent = await good('control','queue_action',{ ...address(legacy.threadId), action: 'send', queue_id: id });
  assert.equal(sent.result.messageId, legacy.human.at(-1).i);
  assert.equal(sent.result.turnId, legacy.turnId);
  const shared = session();
  user(shared, 'current shared turn');
  const immediate = await good('control','send_message',{ ...address(shared.threadId), message: 'steer', when: 'now' });
  assert.equal(immediate.result.native_message_id, shared.human.at(-1).i);
  assert.equal(touches('queue').at(-1).doc.now, true);
  stages.queueInstead = true;
  const queuedInstead = await rpc('control','send_message',{ ...address(shared.threadId), message: 'really queued', when: 'now' });
  assert.equal(queuedInstead.value.state, 'UNKNOWN');
  assert.equal(queuedInstead.value.result.native_queue_id, shared.queue[0].id);
  await good('control','queue_action',{ ...address(shared.threadId), action: 'remove', queue_id: shared.queue[0].id });
});

run('late Devin queue delivery reconciles only the original operation and queue item', async () => {
  stages.tracked = false;
  stages.queueInstead = true;
  const row = session();
  user(row, 'current turn');
  const args = { ...address(row.threadId), message: 'deliver this queue item', when: 'now', client_request_id: randomUUID() };
  const before = touches('queue').length;
  const { value } = await rpc('control', 'send_message', args);
  const status = () => good('read', 'operation_status', { operation_id: value.operation_id });
  assert.equal(value.state, 'UNKNOWN');
  const queueId = row.queue.pop().id;
  row.deliveryQueueId = queueId;
  assert.equal(value.result.native_queue_id, queueId);
  const nativeUser = (id, text, turnId) => ({
    kind: 'user_message', turnId,
    content: [{ content: { type: 'text', text },
      _meta: { 'cognition.ai/clientMessageId': id } }],
  });
  const previous = nativeUser('previous-queue', args.message, row.turnId);
  const messageId = user(row, args.message);
  row.deliveryState = { messages: [previous], optimisticMessages: [nativeUser(queueId, args.message, row.turnId)] };
  for (let i = 0; i < 20 && !row.deliveryReads; i++) await delay(50);
  assert(row.deliveryReads > 0);
  assert.equal((await status()).state, 'UNKNOWN');
  row.deliveryState.messages.push(nativeUser(queueId, args.message, row.turnId));
  row.deliveryState.optimisticMessages = [];
  let receipt;
  for (let i = 0; i < 40; i++) {
    receipt = await status();
    if (receipt.observed_receipt?.state === 'ACKNOWLEDGED') break;
    await delay(50);
  }
  assert.equal(receipt.state, 'UNKNOWN');
  assert.deepEqual(receipt.result, value.result);
  const observed = receipt.observed_receipt;
  assert.equal(observed.state, 'ACKNOWLEDGED');
  assert.equal(observed.result.native_queue_id, queueId);
  assert.equal(observed.result.native_message_id, messageId);
  assert.equal(observed.result.native_turn_id, row.turnId);
  assert.equal(observed.result.queued, false);
  const repeated = (await rpc('control', 'send_message', args)).value;
  assert.equal(repeated.state, 'UNKNOWN');
  assert.deepEqual(repeated.observed_receipt, observed);
  assert.equal(touches('queue').length, before + 1);
});

run('Devin when=now settles the original queue ID after a shared ACP next turn drops the queue client ID', async () => {
  stages.tracked = false;
  stages.queueInstead = true;
  const row = session();
  const prior = '01a23f81-1de6-70de-b214-5e1f20dce34a';
  const next = '4b8a087d-2597-4d6d-a886-03e07dda1644';
  const earlier = Array.from({ length: 5 }, (_, i) => nativeTranscriptMessage('agent_thought', 'fixture ' + i));
  loadedTranscript(row, [...earlier, nativeTranscriptMessage('user_message', 'first message', { clientMessageId: prior })]);
  user(row, 'first message', 'acp5');
  row.turnId = row.transcript.currentTurnId = prior;
  row.transcript.promptInFlight = true;
  const queueId = 'queued-01a23f8131da732a9cc69d883cda08fd';
  stages.nativeQueueId = queueId;
  const args = { ...address(row.threadId), message: 'Continue with `RA_V568_DEVIN_NATIVE_STEER_OK`.',
    when: 'now', client_request_id: randomUUID() };
  const original = (await rpc('control', 'send_message', args)).value;
  const status = async () => {
    await good('internal-control', 'reconcile_operation', { target_operation_id: original.operation_id });
    return good('read', 'operation_status', { operation_id: original.operation_id });
  };
  assert.equal(original.state, 'UNKNOWN');
  assert.equal(original.result.native_queue_id, queueId);
  assert.equal(original.late_send, undefined);
  row.deliveryQueueId = queueId;
  row.transcript.localQueuedMessages = row.queue.slice();
  assert.equal((await status()).state, 'UNKNOWN');
  row.queue.length = row.transcript.localQueuedMessages.length = 0;
  row.transcript.currentTurnId = next;
  const candidate = nativeTranscriptMessage('user_message', escapedPrompt(args.message), {
    clientMessageId: next, timestamp: Date.now(),
  });
  row.transcript.messages.push(nativeTranscriptMessage('agent_thought', 'holder thought'),
    nativeTranscriptMessage('agent_message', 'holder output'), candidate);
  row.transcript.messages.push(candidate);
  assert.equal((await status()).state, 'UNKNOWN', 'two native copies are ambiguous');
  row.transcript.messages.pop();
  const delivered = await status();
  assert.equal(delivered.state, 'ACKNOWLEDGED');
  assert.equal(delivered.result.native_message_id, 'acp8');
  assert.equal(delivered.result.native_append.disposition, 'next_turn');
  row.turnId = next;
  row.transcript.messages.push(nativeTranscriptMessage('agent_thought', 'follow-up thought'));
  terminal(row, 'completed', 'RA_V568_DEVIN_NATIVE_STEER_OK');
  const completed = await status();
  assert.equal(completed.state, 'COMPLETED');
  assert.equal(completed.result.native_queue_id, queueId);
  assert.equal(completed.result.native_append.native_result_id, 'acp10');
  assert.equal(completed.result.native_append.output, 'RA_V568_DEVIN_NATIVE_STEER_OK');
  assert.equal((await rpc('control', 'send_message', args)).value.state, 'COMPLETED');
  assert.equal(touches('queue').filter(write => write.id === row.threadId).length, 1);
});

function permission(row, options) {
  const key = 'incoming-request', requestId = 0;
  const id = 'devin-permission:' + JSON.stringify([row.threadId, row.provider, key, requestId]);
  return { raw: { key, id: requestId, providerId: row.provider, method: 'session/request_permission' },
    permission: { id, key, requestId, providerId: row.provider, toolCall: { title: 'Review fixture', kind: 'read' }, options },
    projected: { id, text: 'Read fixture', fields: [] } };
}
function question(row) {
  const key = 'question-request', requestId = 3;
  return { raw: { key, id: requestId, providerId: row.provider, method: 'elicitation/create' },
    projected: { id: 'devin-elicitation:' + JSON.stringify([row.threadId, row.provider, key, requestId]),
      text: 'Choose mock data', fields: [
        { label: 'Color', options: [{ label: 'Blue', value: 'blue-id' }] },
        { label: 'Count', multiple: true, options: [{ label: 'One', value: 1 }, { label: 'Two', value: 2 }] },
      ] } };
}
const allowOnce = { kind: 'allow_once', optionId: 'native-allow-once', name: 'Allow once' };
const rejectOnce = { kind: 'reject_once', optionId: 'native-reject-once', name: 'Reject once' };
const allowAlways = { kind: 'allow_always', optionId: 'native-always', name: 'Always' };
const decision = (id, row, choice) => ({ task_id: id, kind: row.pending.kind,
  request_id: row.pending.id, decision: choice });

run('approval and question with creation unavailable retain the exact Devin binding', async () => {
  const { task_id: id, result } = await submit('approvals','follow fixture request');
  const row = rows.get(result.thread_id);
  row.pending = permission(row, [allowAlways]);
  const alwaysOnly = await get(id);
  assert.equal(alwaysOnly.state, 'WAITING');
  const before = touches('permission').length;
  assert((await rpc('control','approve_task',decision(id, alwaysOnly, 'once'))).bad);
  assert.equal(touches('permission').length, before);
  stages.creationUnavailable = true;
  const nativeOnce = row.pending = permission(row, [allowAlways, allowOnce]);
  const waiting = await get(id);
  assert.equal(waiting.pending.native.requestId, 0);
  const status = (await good('read', 'list_app_capabilities', { app: 'devin', detail: true, include_sessions: true })).apps.devin;
  assert.equal(status.actions.create_session.available, false);
  assert.equal(status.actions.approve.available, true);
  assert.equal(status.capabilities.questions, true);
  assert.equal(status.sessions.find(session => session.thread_id === row.threadId).sendable, false);
  const approval = decision(id, waiting, 'once');
  for (const caller of [{ ...grant, scope: 'ra:read' }, { ...grant, device: otherDevice }])
    assert((await rpc('control', 'approve_task', approval, caller)).bad);
  assert((await rpc('control', 'approve_task', { ...approval, request_id: 'wrong-request' })).bad);
  stages.targetWindow = 'different-window';
  assert((await rpc('control', 'approve_task', approval)).bad);
  delete stages.targetWindow;
  stages.nativeProject = home;
  assert((await rpc('control', 'approve_task', approval)).bad);
  delete stages.nativeProject;
  const originalTurn = row.turnId;
  row.turnId++;
  assert((await rpc('control', 'approve_task', approval)).bad);
  row.turnId = originalTurn;
  row.pending = null;
  assert((await rpc('control', 'approve_task', approval)).bad);
  assert.equal(touches('permission').length, before);
  row.pending = nativeOnce;
  await good('control', 'approve_task', approval);
  assert((await rpc('control', 'approve_task', approval)).bad);
  assert.equal(touches('permission').length, before + 1);
  const approved = touches('permission').at(-1).doc;
  assert.equal(approved.id, nativeOnce.projected.id);
  assert.equal(approved.optionId, allowOnce.optionId);

  const nativeQuestion = row.pending = question(row);
  const asked = await get(id);
  assert.equal(asked.state, 'WAITING');
  const reply = { ...decision(id, asked, 'once'), client_request_id: 'devin-question',
    answers_json: '[["Blue"],["One","Two"]]' };
  const prepared = await native.prepareNativeTaskQuestion(device, taskFiles().find(row => row.task_id === id), {
    kind: 'question', request_id: asked.pending.id, decision: 'once', answers: [['Blue'],['One','Two']],
  }, auth);
  try {
    row.pending = { ...nativeQuestion, projected: { ...nativeQuestion.projected, text: 'replaced question' } };
    await assert.rejects(prepared.submit(), { code: 'native_request_changed' });
  } finally { prepared.release(); row.pending = nativeQuestion; }
  const answered = await good('control','approve_task',reply);
  assert.deepEqual(touches('question').at(-1).doc.fields, [{ n: 0, value: 'blue-id' }, { n: 1, value: [1,2] }]);
  assert.equal(touches('question').at(-1).doc.id, nativeQuestion.projected.id);
  assert.equal((await good('control','approve_task',reply)).operation_id, answered.operation_id);
  assert((await rpc('control','approve_task',{ ...reply, client_request_id: 'another-devin-question-decision' })).bad);
  assert.equal(touches('question').length, 1);
  const events = pendingOutboundEvents().filter(event => event.taskId === id);
  assert(events.some(event => event.name === 'task.approval_required'));
  assert(events.some(event => event.name === 'task.question_required'));
  terminal(row, 'completed', 'answered');
  assert.equal((await get(id)).state, 'COMPLETED');
});

run('unconfirmed reject stays on the original attempt and cannot repeat the native write', async () => {
  const { task_id: id, result } = await submit('reject-once','permit decision only');
  const row = rows.get(result.thread_id), request = row.pending = permission(row, [rejectOnce]);
  const waiting = await get(id);
  stages.creationUnavailable = true;
  stages.replyKind = 'reject_once';
  stages.uncertainReply = true;
  const reply = { ...decision(id, waiting, 'reject'), client_request_id: 'reject-stable' };
  const first = await rpc('control','approve_task',reply);
  assert.equal(first.value.result.state, 'UNKNOWN');
  assert.equal(touches('permission').at(-1).doc.id, request.projected.id);
  const writes = touches('permission').length;
  await rpc('control','approve_task',reply);
  assert.equal(touches('permission').length, writes);
  assert.equal(getStoredTask(device, id).pending.id, waiting.pending.id);
});

run('modern and legacy exact cancel use the original ACP request, session and turn', async () => {
  const modern = await submit('modern-cancel','exact stop');
  const row = rows.get(modern.result.thread_id);
  const stored = taskFiles().find(row => row.task_id === modern.task_id);
  const preflight = await native.cancelNativeTask(device, stored, { auth, checkOnly: true });
  const original = row.requestKey;
  row.requestKey = 'different-native-request';
  await assert.rejects(native.cancelNativeTask(device, stored, { auth, binding: preflight.binding }), { code: 'native_cancel_turn_changed' });
  assert.equal(touches('stop').length, 0);
  row.requestKey = original;
  const cancelled = await rpc('control','cancel_task',{ task_id: modern.task_id });
  assert.equal(cancelled.value.result.state, 'RUNNING');
  assert.equal(cancelled.value.result.cancel_requested, true);
  assert.equal(nativeOperationResult(readOperationRecord, cancelled.value).cancel_acknowledged, true);
  terminal(row,'cancelled');
  signalNativeTaskChange(app, row.threadId, row.windowId);
  for (let i = 0; i < 30 && getStoredTask(device, modern.task_id).cancel_requested; i++) await delay(10);
  assert.equal(getStoredTask(device, modern.task_id).state,'CANCELLED');
  stages.runtime = 'legacy-acp';
  const legacy = await submit('legacy-cancel','legacy exact stop');
  const legacyResult = await rpc('control','cancel_task',{ task_id: legacy.task_id });
  assert.equal(nativeOperationResult(readOperationRecord, legacyResult.value).cancel_acknowledged, true);
  assert.equal((await get(legacy.task_id)).state,'CANCELLED');
  assert.equal(touches('stop').length, 2);
});

run('Devin exact cancel settles from the matching idle native cancelState without a terminal frame', async () => {
  const sent = await submit('native-stop-reason', 'RA_V568_DEVIN_STOP');
  const row = rows.get(sent.result.thread_id);
  const operation = await rpc('control', 'cancel_task', { task_id: sent.task_id });
  assert.equal(nativeOperationResult(readOperationRecord, operation.value).cancel_acknowledged, true);
  const turnId = row.turnId;
  loadedTranscript(row, [nativeTranscriptMessage('user_message', 'RA_V568_DEVIN_STOP')]);
  const block = row.transcript.messages[0].content[0];
  block.messageId = turnId;
  row.transcript.currentTurnId = turnId + 1;
  row.transcript.lastPromptStopReason = 'cancelled';
  assert.equal((await get(sent.task_id)).state, 'RUNNING', 'a different turn cannot settle the cancel');
  row.transcript.currentTurnId = turnId;
  signalNativeTaskChange(app, row.threadId, row.windowId);
  for (let i = 0; i < 30 && getStoredTask(device, sent.task_id).cancel_requested; i++) await delay(10);
  assert.equal(getStoredTask(device, sent.task_id).state, 'CANCELLED');
  assert.equal(touches('stop').filter(write => write.id === row.threadId).length, 1);
});

run('Devin MCP cancel reaches the exact in-flight turn during a PWA window read', async () => {
  const sent = await submit('v569-stop-during-pwa-read', 'original long-running Devin turn');
  const row = rows.get(sent.result.thread_id);
  assert.equal((await get(sent.task_id)).state, 'RUNNING');
  const release = leaseWindow(app, row.windowId, { view: 'paired-browser' });
  try {
    const { value } = await rpc('control', 'cancel_task', { task_id: sent.task_id, client_request_id: 'v569-stop-operation' });
    assert.equal(nativeOperationResult(readOperationRecord, value).cancel_acknowledged, true);
    assert.equal(touches('stop').filter(write => write.id === row.threadId).length, 1);
    terminal(row, 'cancelled');
    assert.equal((await get(sent.task_id)).state, 'CANCELLED');
  } finally { release(); }
});

run('B5 keeps unknown receipts fenced and retries progress only in the same window', async () => {
  stages.ambiguous = true;
  const before = touches('submitPrompt').length;
  const ambiguousRequest = { app, project_path: root, prompt: 'ambiguous user echo',
    client_request_id: 'indeterminate', session_policy: 'new' };
  const { value: ambiguous } = await rpc('control', 'submit_task', ambiguousRequest);
  assert.equal(ambiguous.state, 'UNKNOWN');
  assert(!dispatchCapacity(app,{ details: true }).holders.flat().some(holder => holder.taskId === ambiguous.task_id));
  const firstRow = rows.get(ambiguous.result.thread_id);
  signalNativeTaskChange(app, firstRow.threadId, firstRow.windowId);
  await delay(10);
  assert.equal(getStoredTask(device, ambiguous.task_id).state, 'UNKNOWN');
  assert.equal(touches('submitPrompt').length, before + 1);
  await rpc('control', 'submit_task', ambiguousRequest);
  assert.equal(touches('submitPrompt').length, before + 1);

  stages.ambiguous = false;
  const exact = await submit('renderer-switch','exact original native turn');
  const row = rows.get(exact.result.thread_id);
  terminal(row,'completed','owned completion');
  stages.progressReads = [];
  stages.targetWindow = 'other-window';
  assert.equal((await get(exact.task_id)).state, 'ACKNOWLEDGED');
  assert.deepEqual(stages.progressReads, []);
  delete stages.targetWindow;
  stages.replaceDuringRead = true;
  // B5 lets the same read confirm completion after it rebinds the original window and thread.
  assert.equal((await get(exact.task_id)).state, 'COMPLETED');
  assert.deepEqual(stages.progressReads, [ws, 'ws://fixture/devin-replaced']);
});

run('background reconciliation of a late receipt keeps the original native ID', async () => {
  stages.replaceAfterWrite = true;
  const args = { app, project_path: root, prompt: 'original native receipt', client_request_id: 'late-receipt', session_policy: 'new' };
  const { value } = await rpc('control', 'submit_task', args);
  assert.equal(value.state, 'UNKNOWN');
  const row = rows.get(value.result.thread_id);
  assert.equal(value.result.native_message_id, row.human[0].i);
  terminal(row, 'completed', 'late exact native result');
  // B3 uses the original receipt after the renderer stabilizes, with no window signal or get_task.
  for (let i = 0; i < 30 && getStoredTask(device, value.task_id).state === 'UNKNOWN'; i++) await delay(50);
  const recovered = getStoredTask(device, value.task_id);
  assert.equal(recovered.state, 'COMPLETED');
  assert.equal(recovered.native_message_id, row.human[0].i);
  assert.equal(recovered.native_turn_id, row.turnId);
  const before = touches('submitPrompt').length;
  assert.equal((await rpc('control', 'submit_task', args)).value.operation_id, value.operation_id);
  assert.equal(touches('submitPrompt').length, before);
});

run('historic non-ACP receipt can stop only an exact bound native turn', async () => {
  const row = session();
  const prompt = 'historic fixture';
  const task_id = randomUUID();
  const nativeMessageId = user(row, prompt, 'historic-native-message');
  const task = { ...address(row.threadId), project: root, device: device.id, task_id, native_request_id: task_id,
    native_message_id: nativeMessageId, native_turn_id: row.turnId, prompt };
  const preflight = await native.cancelNativeTask(device, task, { auth, checkOnly: true });
  assert.equal(preflight.binding.turnId, row.turnId);
  const found = await native.cancelNativeTask(device, task, { auth, binding: preflight.binding });
  assert.equal(found.state, 'ACKNOWLEDGED');
  assert.equal(touches('stop').at(-1).doc.messageId, nativeMessageId);
  assert.equal(touches('stop').at(-1).doc.generationId, row.requestKey);
  const read = await native.readTaskNativeProgress(device, task);
  assert.equal(read.available, false);
});

run('dynamic matrix reports missing evidence and rejects unavailable modes without writing', async () => {
  const row = session();
  stages.tracked = false;
  stages.queueDisabled = true;
  const args = { ...address(row.threadId), message: 'no queue', when: 'queue', operation_id: randomUUID() };
  const before = touches('queue').length;
  await assert.rejects(native.sendNativeMessage(device, args, auth), { kind: 'unsupported' });
  assert.equal(touches('queue').length, before);
  stages.profileMissing = true;
  const { apps } = await good('read','list_app_capabilities',{ app: 'devin', detail: true });
  assert.equal(apps.devin.actions.cancel.status,'UNKNOWN');
  assert.equal(apps.devin.capabilities.queue,false);
  await assert.rejects(native.sendNativeMessage(device, args, auth), { kind: 'temporarily_unavailable' });
  assert.equal(touches('queue').length, before);
});

run('Devin start_task can queue behind an owned turn and retains the original binding', async () => {
  const original = await submit('devin-queue-predecessor', 'previous Devin task');
  const row = rows.get(original.result.thread_id);
  const stop = initializeDurableTaskDispatch(({ device: owner, client }) => owner === device.id && client === grant.client);
  try {
    const before = touches('submitPrompt').length, creates = touches('create').length;
    const nativeQueues = touches('queue').length;
    const inputs = { app, project_path: root, when: 'queue' };
    const staged = await good('internal-control', 'create_task', { ...inputs, window_id: row.windowId, thread_id: row.threadId, prompt: 'queued Devin task' });
    assert.equal(staged.result.next_action, 'review_staged_task');
    const start = { task_id: staged.task_id, client_request_id: 'devin-start-queue' };
    const queued = await good('internal-control', 'start_task', start);
    assert.equal(queued.state, 'QUEUED');
    assert.equal(queued.result.waiting_reason, 'session_busy_or_waiting');
    assert.equal(queued.result.thread_id, row.threadId);
    const cancelled = await good('control', 'submit_task', { ...inputs, continue_task_id: original.task_id,
      prompt: 'cancelled queued task', client_request_id: 'devin-cancel-queue' });
    assert.equal(cancelled.state, 'QUEUED');
    assert.equal((await good('control', 'cancel_task', { task_id: cancelled.task_id })).result.state, 'CANCELLED');
    assert.equal(touches('submitPrompt').length, before);
    assert.equal(touches('queue').length, nativeQueues);

    terminal(row, 'completed', 'previous Devin result');
    for (let i = 0; i < 120 && !getStoredTask(device, staged.task_id).native_message_id; i++) await delay(50);
    const receipt = await good('read', 'operation_status', { operation_id: queued.operation_id });
    assert.equal(receipt.state, 'QUEUED');
    assert(['ACKNOWLEDGED', 'RUNNING'].includes(receipt.current_task.state));
    assert.equal(receipt.current_task.thread_id, row.threadId);
    assert.equal(receipt.current_task.native_message_id, row.human.at(-1).i);
    assert.equal(receipt.current_task.native_turn_id, row.turnId);
    assert.equal(row.human.at(-1).t, 'queued Devin task');
    terminal(row, 'completed', 'queued Devin result');
    assert.equal((await get(staged.task_id)).output, 'queued Devin result');
    assert.equal((await good('internal-control', 'start_task', start)).operation_id, queued.operation_id);
    assert.equal(touches('submitPrompt').length, before + 1);
    assert.equal(touches('create').length, creates);
  } finally { stop(); }
});

run('MCP Devin model settings validate the ACP candidate and require exact readback', async () => {
  const row = session();
  const target = { ...address(row.threadId), kind: 'model' };
  assert.equal((await good('read', 'read_session', { ...target, view: 'settings' })).items.find(item => item.checked).value, 'fixture-model');
  const start = touches('modelSetting').length;
  assert((await rpc('control', 'set_session_setting', { ...target, value: 'unknown' })).bad);
  assert.equal(touches('modelSetting').length, start);
  const updated = await good('control', 'set_session_setting', {
    ...target, value: 'replacement', client_request_id: 'devin-fixture-model',
  });
  assert.equal(updated.result.state, 'CONFIRMED');
  assert.equal(updated.result.applies_to, 'next_submission');
  assert.equal((await good('read', 'read_session', { ...target, view: 'settings' })).items.find(item => item.checked).value, 'replacement');
  assert.deepEqual(touches('modelSetting').slice(start), [{ kind: 'modelSetting', id: row.threadId }]);
});

for (const kind of ['permission', 'question']) {
  run(`an ACP submit held by immediate ${kind} records WAITING before the composer promise settles`, async () => {
    const continued = kind === 'question';
    let original;
    if (continued) {
      original = await submit('before-immediate-question', 'original prompt');
      terminal(rows.get(original.result.thread_id), 'completed', 'original result');
      assert.equal((await get(original.task_id)).state, 'COMPLETED');
    }
    stages.waitOnSubmit = row => kind === 'permission' ? permission(row, [allowOnce]) : question(row);
    const started = touches('submitPrompt').length, decisions = touches(kind).length;
    try {
      const prompt = 'pause immediately for ' + kind;
      const value = continued
        ? await good('control', 'submit_task', { app, project_path: root, prompt,
          continue_task_id: original.task_id, client_request_id: 'immediate-question' })
        : await submit('immediate-permission', prompt);
      const task = nativeTaskReceipt(value);
      const row = rows.get(task.thread_id);
      assert.equal(task.state, 'WAITING');
      if (continued) assert.equal(task.thread_id, original.result.thread_id);
      assert.equal(task.native_message_id, row.human.at(-1).i);
      assert.equal(task.native_turn_id, row.turnId);
      assert.equal(task.pending.kind, kind);
      assert.match(task.pending.id, /^devin[pq]-[a-f0-9]{64}$/);
      assert(pendingOutboundEvents().some(event => event.taskId === task.task_id
        && event.name === (continued ? 'task.question_required' : 'task.approval_required')));
      const approve = { ...decision(task.task_id, task, 'once'),
        ...(continued && { answers_json: '[["Blue"],["One"]]' }) };
      await good('control', 'approve_task', approve);
      assert.equal(touches(kind).length, decisions + 1);
      assert.equal(touches('submitPrompt').length, started + 1);
      row.finishSubmit.resolve(true);
      terminal(row, 'completed', 'answered immediately');
      assert.equal((await get(task.task_id)).state, 'COMPLETED');
    } finally {
      for (const session of rows.values()) session.finishSubmit?.resolve(true);
    }
  });
}

async function priorTranscript(id, prompt) {
  const initial = nativeTaskReceipt(await submit('seed-' + id, 'original task'));
  const row = rows.get(initial.thread_id);
  terminal(row, 'completed', 'initial answer');
  assert.equal((await get(initial.task_id)).state, 'COMPLETED');
  const at = Date.now() - 60000;
  loadedTranscript(row, [
    nativeTranscriptMessage('user_message', 'original task', { timestamp: at, clientMessageId: 'first-turn' }),
    nativeTranscriptMessage('agent_message', 'initial answer'),
    nativeTranscriptMessage('user_message', escapedPrompt(prompt), { timestamp: at + 1, clientMessageId: 'older-identical-turn' }),
    ...Array.from({ length: 127 }, (_, i) => nativeTranscriptMessage('agent_thought', 'history ' + i)),
  ]);
  return { initial, row };
}

for (const kind of ['reply', 'permission', 'question']) {
  run('Devin continues a long replayed ACP transcript with escaped backticks and ' + kind, async () => {
    const prompt = 'Reply with ' + String.fromCharCode(96) + 'RA_DEVIN_LONG_HISTORY' + String.fromCharCode(96);
    const { initial, row } = await priorTranscript(kind, prompt);
    if (kind !== 'reply') stages.waitOnSubmit = row => kind === 'permission' ? permission(row, [allowOnce]) : question(row);
    const count = touches('submitPrompt').length;
    try {
      const result = nativeTaskReceipt(await good('control', 'submit_task', { app, project_path: root, prompt,
        continue_task_id: initial.task_id, client_request_id: 'long-history-' + kind }));
      assert.equal(result.thread_id, row.threadId);
      assert.equal(result.native_message_id, 'acp130');
      assert.equal(result.native_turn_id, 'native-turn-130');
      assert.equal(touches('submitPrompt').length, count + 1);
      if (kind === 'reply') {
        assert.equal(result.state, 'ACKNOWLEDGED');
        assert.equal((await get(result.task_id)).state, 'RUNNING');
      } else {
        assert.equal(result.state, 'WAITING');
        assert.equal(result.pending.kind, kind);
        assert.equal(result.pending.native.messageId, 'acp130');
        assert.match(result.pending.id, /^devin[pq]-[a-f0-9]{64}$/);
        await good('control', 'approve_task', { ...decision(result.task_id, result, 'once'),
          ...(kind === 'question' && { answers_json: '[["Blue"],["One"]]' }) });
        row.finishSubmit.resolve(true);
        stages.waitOnSubmit = null;
      }
      terminal(row, 'completed', 'unique Devin continuation reply');
      const done = await get(result.task_id);
      assert.equal(done.state, 'COMPLETED');
      assert.equal(done.native_result_id, 'acp131');
      assert.equal(done.output, 'unique Devin continuation reply');
    } finally {
      row.finishSubmit?.resolve(true);
    }
  });
}

run('Devin recovers an UNKNOWN past continuation from its original operation without resending', async () => {
  const prompt = 'Echo ' + String.fromCharCode(96) + 'RA_DEVIN_LATE' + String.fromCharCode(96);
  const { initial, row } = await priorTranscript('late', prompt);
  const before = touches('submitPrompt').length;
  const args = { app, project_path: root, continue_task_id: initial.task_id, prompt, client_request_id: 'reconcile-existing-deferred' };
  stages.withholdReceipt = true;
  const { bad, value: operation } = await rpc('control', 'submit_task', args);
  assert(bad);
  assert.equal(operation.state, 'UNKNOWN');
  const original = nativeOperationResult(readOperationRecord, operation);
  assert.equal(original.note, 'native_submit_unconfirmed');
  assert.equal(original.native_message_id, '');
  assert.equal(touches('submitPrompt').length, before + 1);

  terminal(row, 'completed', 'original historical reply');
  const copy = structuredClone(row.transcript.messages[130]);
  copy.content[0]._meta['cognition.ai/clientMessageId'] = 'ambiguous-turn';
  row.transcript.messages.push(copy);
  assert.equal((await get(operation.task_id)).state, 'UNKNOWN');
  row.transcript.messages.pop();

  const future = original.updated + 1;
  row.transcript.messages.push(
    nativeTranscriptMessage('user_message', prompt, { timestamp: future, clientMessageId: 'later-turn' }),
    nativeTranscriptMessage('agent_message', 'different historical reply'),
    ...Array.from({ length: 121 }, (_, i) => nativeTranscriptMessage('agent_thought', 'later ' + i)),
  );
  row.transcript.currentTurnId = 'later-turn';
  const { dispatch_boundary: fence } = original;
  assert(row.human.at(-1).sentAt >= fence.at);
  assert.equal((await getStoredTask(device, operation.task_id)).state, 'UNKNOWN');

  const beforeReadback = await good('read', 'operation_status', { operation_id: operation.operation_id });
  assert.equal(beforeReadback.current_task.state, 'UNKNOWN');
  assert.equal((await get(operation.task_id)).state, 'COMPLETED');
  const receipt = await good('read', 'operation_status', { operation_id: operation.operation_id });
  assert.equal(receipt.state, 'UNKNOWN');
  assert.equal(receipt.task_id, operation.task_id);
  assert.equal(receipt.current_task.native_message_id, 'acp130');
  assert.equal(receipt.current_task.native_turn_id, 'native-turn-130');
  assert.equal(receipt.current_task.native_result_id, 'acp131');
  assert.equal((await good('read', 'read_task_output', { task_id: operation.task_id })).output, 'original historical reply');
  assert.equal((await get(operation.task_id)).native_message_id, 'acp130');
  assert.equal((await good('control', 'submit_task', args)).task_id, operation.task_id);
  assert.equal(touches('submitPrompt').length, before + 1);
});

run('Devin observes the original holder result after the queued successor becomes the current turn', async () => {
  const prompt = 'Fixture original holder';
  const { initial, row } = await priorTranscript('holder', prompt);
  const holder = nativeTaskReceipt(await submit('v569-original-holder', prompt, { session_policy: 'reuse', continue_task_id: initial.task_id }));
  const original = await get(holder.task_id);
  assert.equal(original.state, 'RUNNING');
  assert.equal(original.native_message_id, 'acp130');
  const successor = nativeTranscriptMessage('user_message', 'fixture next queued turn', { clientMessageId: 'next-turn' });
  row.transcript.messages.push(nativeTranscriptMessage('agent_message', 'exact holder reply'), successor,
    nativeTranscriptMessage('agent_message', 'different next-turn reply'));
  row.transcript.currentTurnId = 'next-turn';
  assert.equal((await get(holder.task_id)).state, 'RUNNING', 'the next turn alone is not terminal proof');
  row.transcript.turnStats[original.native_turn_id] = { cause: 'complete' };
  const done = await get(holder.task_id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.native_turn_id, original.native_turn_id);
  assert.equal(done.native_result_id, 'acp131');
  assert.equal(done.output, 'exact holder reply');
});

run('Devin exact idle ACP transcript without a reply releases the original task', async () => {
  const row = session();
  loadedTranscript(row, []);
  const request = { app, project_path: root, prompt: 'idle ACP without a result',
    thread_id: row.threadId, window_id: row.windowId, client_request_id: 'devin-idle-without-result' };
  const task = nativeTaskReceipt(await good('control', 'submit_task', request));
  assert.equal(task.state, 'ACKNOWLEDGED');
  assert.equal(row.transcript.messages.length, 1);
  Object.assign(row.transcript, { promptInFlight: false, pendingPrompts: 0 });
  row.active = false;
  assert.equal((await get(task.task_id)).state, 'ACKNOWLEDGED');
  const { reconcileDispatchClaims } = await import('../../server/agent/dispatch-capacity.mjs');
  await reconcileDispatchClaims({ app, threadId: row.threadId, occupancy: true });
  const result = getStoredTask(device, task.task_id);
  assert.equal(result.state, 'UNKNOWN');
  assert.equal(result.note, 'native_idle_without_terminal_result');
  assert.equal(touches('submitPrompt').filter(call => call.id === row.threadId).length, 1);
});

run('Devin closed window releases the seat for the original native binding', async () => {
  const task = nativeTaskReceipt(await submit('devin-closed-window', 'Claude or Cursor must not hold this Devin seat'));
  const { reconcileDispatchClaims } = await import('../../server/agent/dispatch-capacity.mjs');
  const before = touches('submitPrompt').length;
  stages.targetWindow = 'another-window';
  try {
    await reconcileDispatchClaims({ app, threadId: task.thread_id, occupancy: true });
    assert.equal(getStoredTask(device, task.task_id).state, 'UNKNOWN');
    assert.equal(getStoredTask(device, task.task_id).note, 'native_window_closed');
    assert(!dispatchCapacity(app, { details: true }).holders.flat().some(row => row.taskId === task.task_id));
    assert.equal(touches('submitPrompt').length, before);
  } finally { delete stages.targetWindow; }
});


async function seedContinuation(id) {
  const initial = nativeTaskReceipt(await submit('seed-' + id, 'first fixture prompt'));
  const row = rows.get(initial.thread_id);
  terminal(row, 'completed', 'original fixture result');
  assert.equal((await get(initial.task_id)).state, 'COMPLETED');
  return Object.assign(row, { parent: initial.task_id });
}

for (const factor of [2, 5, 10]) {
  run(`Devin waits for a ${factor}x delayed owning Send control and submits once`, async () => {
    const row = await seedContinuation('devin-committed-composer-' + factor);
    stages.realComposer = stages.inputCommitPending = true;
    stages.commitAfterMs = 6 * factor;
    const req = { app, project_path: root, prompt: 'fixture ready after React commit',
      client_request_id: 'devin-committed-composer-cont-' + factor, continue_task_id: row.parent };
    const previous = row.composerTriggers;
    const result = nativeTaskReceipt(await good('control', 'submit_task', req));
    assert.equal(result.state, 'ACKNOWLEDGED');
    assert.equal(row.composerTriggers, previous + 1);
    const proof = result.native_submit_observation;
    assert.equal(proof.branch, 'shared_acp');
    assert.equal(proof.handler, 'onSubmit');
    assert.ok(proof.draft_ready_at <= proof.handler_called_at && proof.handler_called_at <= proof.accepted_at);
    assert.equal(proof.native_message_id, result.native_message_id);
    assert.equal((await good('control', 'submit_task', req)).task_id, result.task_id);
    assert.equal(row.composerTriggers, previous + 1);
    assert.deepEqual((await get(result.task_id)).native_submit_observation, proof);
    terminal(row, 'completed', 'fixture result');
    assert.equal((await get(result.task_id)).state, 'COMPLETED');
  });
}

run('Devin accepts a committed Slate draft when only the Send empty indicator is stale', async () => {
  const row = await seedContinuation('devin-stale-empty');
  stages.realComposer = stages.inputCommitPending = stages.committedSlate = true;
  stages.waitOnSubmit = selected => permission(selected, [allowOnce]);
  const previous = row.composerTriggers;
  const result = nativeTaskReceipt(await good('control', 'submit_task', {
    app, project_path: root, prompt: 'fixture tool requires approval',
    client_request_id: 'devin-stale-empty-continue', continue_task_id: row.parent,
  }));
  try {
    assert.equal(result.state, 'WAITING');
    assert.equal(result.pending.kind, 'permission');
    assert.equal(result.native_submit_observation.handler, 'onSubmit');
    assert.equal(result.native_submit_observation.native_message_id, result.native_message_id);
    assert.equal(row.composerTriggers, previous + 1);
  } finally { row.finishSubmit?.resolve(); }
});

run('Devin immediate send reports a native next turn without claiming same-turn steer or writing again', async () => {
  stages.tracked = false;
  const row = session();
  user(row, 'active native turn');
  const original = row.turnId, next = stages.nextTurn = 'actual-next-turn';
  const writes = touches('queue').length;
  const { result } = await good('control','send_message',{ ...address(row.threadId), when: 'now', message: 'steer fixture' });
  assert.equal(result.native_message_id, row.human.at(-1).i);
  assert.equal(result.native_submit_observation.disposition, 'next_turn');
  assert.equal(result.native_submit_observation.expected_turn_id, original);
  assert.equal(result.native_submit_observation.observed_turn_id, next);
  assert.equal(touches('queue').length, writes + 1);
});

test('shared ACP stop waits for cancellation proof from the same turn after a notification with no return value', async () => {
  const page = fs.readFileSync(path.join(process.env.CANDIDATE, 'server/drivers/devin/page/session-actions.js'), 'utf8');
  const start = page.indexOf('  const confirmSharedDevinStop =');
  const end = page.indexOf('\n  };', page.indexOf('  const cancelDevinWindow =', start));
  assert(start >= 0 && end > start);
  const source = page.slice(start, end + 5);
  const before = { active: true, providerId: 'devin-cli', turnId: 'original', human: { i: 'acp7' }, pending: [] };
  let state = before, count = 0, fill, clock = 0;
  const handle = { store: {}, connection: { send(packet) {
    assert.equal(packet.method, 'session/cancel');
    assert.equal(packet.params.sessionId, 'fixture-thread');
    count++;
    setImmediate(() => { state = fill; });
  } } };
  const stop = vm.runInNewContext(source + '\ncancelDevinWindow', {
    performance: { now: () => ++clock }, taskTiming: { devin_cancel_receipt: 200, devin_composer_poll: 1 },
    setTimeout, remoteContext: null, devinLegacy: () => null, devinSessionHandle: () => handle,
    devinCancelState: () => state, devinNativeId: id => id,
    sendDevinCancellation: (send, sessionId) => send({ method: 'session/cancel', params: { sessionId } }),
  });
  const cases = [
    [{ ...before, active: false, terminal: { status: 'cancelled' } }, true],
    [{ ...before, active: false, terminal: { status: 'completed' } }, false],
    [{ ...before, turnId: 'replacement' }, false],
  ];
  for (const [result, expected] of cases) {
    state = before;
    fill = result;
    assert.equal(await stop('fixture-thread', { phoneTurnId: before.turnId }), expected);
  }
  assert.equal(count, cases.length);
});

run('Devin known not-triggered outcomes report the failing gate and never invoke a handler', async () => {
  const row = await seedContinuation('devin-refused-composer');
  const previous = row.composerTriggers;
  for (const [reason, flags] of Object.entries({
    input_empty: { realComposer: true, inputCommitPending: true },
    send_control_disabled: { realComposer: true, submitDisabled: true, externalEcho: true },
    receipt_baseline_unavailable: { realComposer: true, baselineUnavailable: true },
  })) {
    Object.assign(stages, flags);
    const req = { app, project_path: root, prompt: 'fixture ' + reason,
      client_request_id: 'devin-refused-' + reason, continue_task_id: row.parent };
    const { value, bad } = await rpc('control', 'submit_task', req);
    assert(bad);
    const task = await get(value.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.error, 'native_devin_submission_not_triggered');
    assert.equal(task.note, 'native_devin_submission_not_triggered');
    const proof = task.native_submit_observation;
    assert.equal(proof.failure_reason, reason);
    assert.equal(proof.handler_called_at, undefined);
    assert.equal(proof.accepted_at, undefined);
    assert.equal(!!proof.draft_ready_at, reason === 'send_control_disabled');
    const { traces } = await good('internal-read', 'read_task_diagnostics', { task_id: task.task_id });
    const events = traces[0].events;
    assert(events.some(event => event.reason === 'native_devin_submission_not_triggered' && event.failure_reason === reason));
    assert(!events.some(event => event.reason === 'composer_handler_called'));
    assert.equal(row.composerTriggers, previous);
    assert.equal((await rpc('control', 'submit_task', req)).value.task_id, task.task_id);
    assert.equal(row.composerTriggers, previous);
    for (const flag of Object.keys(flags)) delete stages[flag];
  }
});

run('Devin reads native acceptance while the actual composer handler promise is still pending', async () => {
  const row = await seedContinuation('devin-pending-handler');
  stages.realComposer = true;
  stages.waitOnSubmit = selected => permission(selected, [allowOnce]);
  const previous = row.composerTriggers;
  const result = nativeTaskReceipt(await good('control', 'submit_task', {
    app, project_path: root, prompt: 'accepted before browser callback settles',
    client_request_id: 'devin-pending-handler-cont', continue_task_id: row.parent,
  }));
  try {
    assert.equal(result.state, 'WAITING');
    assert.equal(result.pending.kind, 'permission');
    assert.equal(result.native_submit_observation.handler, 'onSubmit');
    assert.equal(result.native_submit_observation.native_message_id, result.native_message_id);
    assert.ok(result.native_submit_observation.accepted_at);
    assert.equal(row.composerTriggers, previous + 1);
  } finally { row.finishSubmit?.resolve(true); }
});

run('Devin continuation diagnostic identifies a nonmatching native user message after handler invocation', async () => {
  const row = await seedContinuation('devin-diagnostic-receipt');
  stages.realComposer = true;
  stages.echoOverride = 'private unrelated native text';
  const previous = row.composerTriggers;
  const { value } = await rpc('control', 'submit_task', {
    app, project_path: root, prompt: 'private expected native text',
    client_request_id: 'devin-diagnostic-receipt-cont', continue_task_id: row.parent,
  });
  assert.equal(value.state, 'UNKNOWN');
  const { traces } = await good('internal-read', 'read_task_diagnostics', { operation_id: value.operation_id });
  const events = traces[0].events, native = row.human.at(-1).i;
  assert(events.some(event => event.phase === 'selection' && event.reason === 'explicit_continuation'));
  assert(events.some(event => event.phase === 'baseline' && !event.baseline_message_ids.includes(native)));
  assert(events.some(event => event.reason === 'composer_handler_called' && event.branch === 'shared_acp' && event.handler === 'onSubmit'));
  assert(events.some(event => event.reason === 'native_candidate_text_mismatch' && event.observed_message_ids.includes(native)
    && event.matched_count === 0 && event.text_mismatch_count === 1));
  assert(events.some(event => event.phase === 'state' && event.from === 'SUBMITTING' && event.to === 'UNKNOWN'));
  assert(!JSON.stringify(traces).includes('private'));
  assert.equal(row.composerTriggers, previous + 1);
});

run('Devin handler rejection without an original native echo retains UNKNOWN without replay', async () => {
  const row = await seedContinuation('devin-rejected-handler');
  stages.realComposer = true;
  stages.handlerError = 'fixture native callback rejected';
  const req = { app, project_path: root, prompt: 'native result ambiguous after the call',
    client_request_id: 'devin-rejected-handler-cont', continue_task_id: row.parent };
  const previous = row.composerTriggers;
  const { value } = await rpc('control', 'submit_task', req);
  const task = await get(value.task_id);
  assert.equal(task.state, 'UNKNOWN');
  assert.equal(task.error, 'native_devin_submission_unconfirmed');
  assert.equal(task.native_submit_observation.failure_reason, 'handler_rejected');
  assert.equal(task.native_submit_observation.failure_detail, stages.handlerError);
  const { traces } = await good('internal-read', 'read_task_diagnostics', { task_id: task.task_id });
  assert(traces[0].events.some(event => event.reason === 'composer_handler_rejected' && event.failure_reason === 'handler_rejected'));
  assert(!JSON.stringify(traces).includes(stages.handlerError));
  assert.ok(task.native_submit_observation.handler_called_at);
  assert.equal(task.native_submit_observation.accepted_at, undefined);
  assert.equal(row.composerTriggers, previous + 1);
  assert.equal((await rpc('control', 'submit_task', req)).value.task_id, task.task_id);
  assert.equal(row.composerTriggers, previous + 1);
});
