import { rendererTiming } from '../../server/task-timing.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const directory = path.join(process.env.CURSOR_QA_CANDIDATE, 'server/drivers');
const fragments = [
  'cursor/page/composer.js', 'shared/page/composer.js',
  'cursor/page/menus.js', 'shared/page/menus.js', 'cursor/page/chat-cursor-times.js', 'cursor/page/chat-extract.js',
  'cursor/page/chat-native-items.js', 'cursor/page/session-actions.js', 'shared/page/session-actions.js',
];
const source = fragments.map(file => fs.readFileSync(path.join(directory, file), 'utf8')).join('\n');
const plain = value => JSON.parse(JSON.stringify(value));
const thread = 'qa-thread', project = '/qa/project';
const efforts = { id: 'reasoning_effort', parameterType: { enumParameter: { values: [
  { value: 'medium', displayName: 'Medium' }, { value: 'high', displayName: 'High' },
  { value: 'locked', displayName: 'Restricted', disabled: true },
] } } };

function setup() {
  const target = { composerId: thread, workspaceIdentifier: { uri: { scheme: 'file', path: project } },
    modelConfig: { selectedModels: [{ modelId: 'default', parameters: [] }] },
    status: 'generating', chatGenerationUUID: 'original-generation', latestChatGenerationUUID: 'original-generation',
    fullConversationHeadersOnly: [{ bubbleId: 'parent-message', type: 1 }],
    conversationMap: { 'parent-message': { bubbleId: 'parent-message', type: 1, text: 'original starting prompt',
      requestId: 'original-generation' } } };
  const handle = { data: target }, selections = () => target.modelConfig.selectedModels;
  const modelButton = {}, picker = { selections: selections(), onSelectionChange: () => assert.fail('wrong composer setter'),
    defaultVisibleModelIds: ['default', 'native-grok-id', 'conflict', 'disabled'], models: [
      { name: 'default', clientDisplayName: 'Auto' },
      { name: 'grok-4.7', id: 'native-grok-id', clientDisplayName: 'Grok 4.7', inputboxShortModelName: 'Grok',
        parameterDefinitions: [efforts] },
      { name: 'conflict', clientDisplayName: 'Grok 4.7' },
      { name: 'disabled', clientDisplayName: 'Restricted', disabled: true },
      { name: 'hidden', clientDisplayName: 'Other device model' },
    ] };
  const sent = [], writes = [], queued = [], promotions = [], clicks = [], bubbles = new Map();
  const state = { active: thread, ignoreSelectionWrite: false, canSteer: true, nativeStalls: false };
  const timers = new Set();
  const settle = item => {
    const { messageId } = item.delivery;
    queued.splice(queued.indexOf(item), 1);
    const requestId = 'requestId' in state ? state.requestId : '';
    Object.assign(bubbles.get(messageId), { requestId, isOptimistic: false });
    target.fullConversationHeadersOnly.push({ bubbleId: messageId, type: 1 });
    if (state.duplicateMessage) target.fullConversationHeadersOnly.push({ bubbleId: messageId, type: 1 });
    if (state.changeGeneration) target.chatGenerationUUID = target.latestChatGenerationUUID = 'successor-generation';
  };
  const queue = {
    getQueueItems: () => queued,
    saveEditedItemBackToQueue: () => assert.fail('should not edit any queued item'),
    toComposerQueueItem: item => ({ query: item.query }),
    isSteeringAvailable: () => state.canSteer && queued.length > 0,
    async promoteQueueItemToSteer(id) {
      promotions.push(id);
      const item = queued.find(item => item.id === id);
      assert(item);
      const messageId = 'message-from-' + id;
      item.delivery = { kind: state.kind || 'promoting_to_steer', expectedRunId: state.deliveryRun || target.chatGenerationUUID,
        injectionId: state.injectionId || id, messageId };
      const bubble = { bubbleId: messageId, requestId: '', type: 1, text: item.query, isSteer: true, isOptimistic: true };
      bubbles.set(messageId, bubble);
      target.conversationMap[messageId] = bubble;
      if (state.capabilitySettles) await Promise.resolve().then(() => settle(item));
      return true;
    },
  };
  const queueSelector = '[data-queue-row]';
  const queueRows = () => queued.map(item => {
    const row = { dataset: { queueItemId: item.id }, scrollIntoView() {},
      querySelectorAll: () => state.noSteerControl ? [interrupt] : state.duplicateControl ? [steer, duplicate, interrupt] : [steer, interrupt] };
    const control = (label, execute, action) => ({
      isConnected: true, textContent: label,
      getAttribute: attr => attr === 'data-queue-action' ? action : null,
      closest: selector => selector === queueSelector ? row : state.disabledControl ? row : null,
      click: execute,
    });
    const steer = control('Steer ⏎', () => {
      clicks.push(item.id);
      queue.promoteQueueItemToSteer(item.id).then(() => {
        if (state.deliveryTicks) state.pendingDelivery = item;
        else if (!state.nativeStalls) settle(item);
      });
    });
    const duplicate = control('Steer', () => assert.fail('duplicated control is ambiguous'));
    const interrupt = control('Interrupt ⏎', () => assert.fail('should not click Interrupt'), 'steer');
    return row;
  });
  target.capabilities = [queue];
  const workbench = { id: 'qa-workspace', uri: { scheme: 'file', path: project } };
  const creation = [], createdComposers = new Map();
  const services = { data: {
    getComposerBubbleUntracked: (_handle, id) => bubbles.get(id),
    getHandleIfLoaded: id => id === thread ? handle : null,
    getComposerHandleById: async id => id === thread ? handle : createdComposers.get(id) ?? null,
    async persistComposerWorkspacePlacement(id, placement) {
      creation.push(['persist', id, placement]);
      if (state.failCreationPersistence) throw Error('placement write failed');
    },
    async syncComposerHeadersFromCanonicalStorage() { creation.push(['sync']); },
    getComposerDataIfLoaded: id => id === thread ? target : null,
    _storageService: { collectionQuery: async () => [] },
  }, composer: {
    async createComposer(options) {
      const id = options.partialState.composerId || 'native-generated-id';
      creation.push(['create', id, options]);
      createdComposers.set(id, { data: { ...options.partialState, composerId: id } });
      return { composerId: id };
    },
    async openComposer(id) { creation.push(['open', id]); },
    composerChatService: {
    _workspaceContextService: { getWorkspace: () => ({ folders: [] }) },
    _modelConfigService: { getSelectedModelsForComposer: selections,
      async setModelConfigForComposer(received, config) {
        assert.equal(received, handle);
        writes.push(config);
        if (!state.ignoreSelectionWrite) target.modelConfig = config;
      } },
    async submitChatMaybeAbortCurrent(id, text, options) {
      sent.push({ id, text, options });
      if (options.ignoreQueuing) return;
      queued.push({ id: 'native-queue-' + sent.length, query: text });
      if (state.ambiguous) queued.push({ id: 'concurrent-same-text', query: text });
    },
  } } };
  const api = vm.runInNewContext(source + '\n({ nativeSessionInfo, nativeSessionAction, nativeSettingMenu, dispatchNativeTarget, cursorImageCompletionAt, cursorNativeQuestions, cursorSteeredTurnTerminal: typeof cursorSteeredTurnTerminal === "function" ? cursorSteeredTurnTerminal : () => null });', {
    taskTiming: rendererTiming(),
    doc: { defaultView: { JSON, vscode: { context: { configuration: () => ({ workspace: workbench }) } } },
      querySelectorAll: selector => selector.includes('.vscode-model-picker__trigger') ? [modelButton] : [] },
    window: { __remoteAgentCursorServices: services },
    remoteContext: { app: 'cursor', threadId: thread }, activeThread: () => state.active,
    COMPOSER: 'test-composer', chooseComposer: () => null, vis: () => true, codexFiberProps: element => element === modelButton ? [picker] : [],
    uriFilePath: uri => uri.path, samePath: (a, b) => a === b, cursorProjectPicker: () => null,
    QUEUE_ROW: queueSelector, queueRows, center: () => ({ x: 20, y: 10 }),
    nativeWaiting: () => ({ waitingToolIds: state.waiting ? ['pending-request'] : [] }),
    document: { getElementById: () => null }, composerTarget: () => null, queued: () => [],
    RemoteAgentRules: { isLocalFileReference: () => false },
    mergeImageSources: (...sources) => [...new Set(sources.flat().filter(Boolean))],
    nativeMarkdownItem: (i, k, t, sentAt, images) => ({ i, k, t, sentAt, images }),
    setTimeout: callback => queueMicrotask(() => {
      if (state.pendingDelivery && --state.deliveryTicks === 0) settle(state.pendingDelivery);
      if (state.resetDelivery) {
        delete queued[0].delivery;
        state.resetDelivery = false;
      }
      callback();
    }),
    setInterval: callback => { timers.add(callback); return callback; },
    clearInterval: callback => timers.delete(callback),
  });
  return { api, creation, writes, sent, state, target, queued, promotions, clicks, bubbles, tick: () => [...timers].forEach(fn => fn()) };
}

test('native picker keeps exact IDs, resolves advertised aliases and rejects hidden/ambiguous/disabled', async () => {
  const { api, target, writes } = setup();
  const set = (kind, value) => api.nativeSessionAction('cursor', thread, 'taskSetting', { project, kind, value });
  const excluded = ['hidden', 'Grok 4.7', 'disabled', 'unknown'];
  for (const value of excluded) assert.equal((await set('model', value)).rejected, 'native_setting_not_available');
  assert.equal(writes.length, 0);
  assert.deepEqual(plain(api.dispatchNativeTarget('cursor', { model: 'native-grok-id', effort: 'high' })),
    { model: 'grok-4.7', effort: 'high' });
  for (const value of excluded) assert.equal(api.dispatchNativeTarget('cursor', { model: value, effort: 'high' }), null);
  for (const model of ['grok-4.7', 'native-grok-id', 'Grok']) {
    const selected = await set('model', model);
    assert(selected.menu.items.some(row => row.id === 'grok-4.7' && row.nativeId === 'native-grok-id' && row.checked));
  }
  assert.equal(writes.length, 1);
  target.modelConfig.selectedModels[0].parameters = [{ id: 'fast', value: 'true' }];
  const selected = await set('effort', 'high');
  assert(selected.menu.items.some(row => row.id === 'high' && row.label === 'High' && row.checked));
  assert((await set('effort', 'High')).menu.items.some(row => row.id === 'high' && row.checked));
  assert.equal((await set('effort', 'locked')).rejected, 'native_setting_not_available');
  assert.deepEqual(plain(target.modelConfig.selectedModels[0].parameters),
    [{ id: 'fast', value: 'true' }, { id: 'reasoning_effort', value: 'high' }]);
});

test('native picker refuses switched window, different project and unconfirmed write', async () => {
  const { api, writes, state } = setup();
  const set = root => api.nativeSessionAction('cursor', thread, 'taskSetting', { project: root, kind: 'model', value: 'grok-4.7' });
  assert.equal((await set('/different/project')).rejected, 'native_window_context_changed');
  state.active = 'foreign-thread';
  assert.equal((await set(project)).rejected, 'native_window_context_changed');
  assert.equal(writes.length, 0);
  state.active = thread;
  state.ignoreSelectionWrite = true;
  assert.equal(await set(project), null);
  assert.equal(writes.length, 1);
});

test('native send checks active generation again immediately before the submitter', async () => {
  const { api, sent, state, target } = setup();
  const send = () => api.nativeSessionAction('cursor', thread, 'send', { when: 'queue', requireActive: true,
    requestId: 'request-exact', steerGenerationId: 'original-generation', text: 'fixture prompt' });
  state.active = 'foreign-thread';
  assert.equal((await send()).dispatchRejected, 'native_window_context_changed');
  state.active = thread;
  target.chatGenerationUUID = 'successor';
  assert.equal((await send()).dispatchRejected, 'native_turn_changed');
  target.chatGenerationUUID = 'original-generation';
  target.status = 'completed';
  assert.equal((await send()).dispatchRejected, 'native_turn_changed');
  assert.equal(sent.length, 0);
  target.status = 'generating';
  target.editingQueueItemId = 'already-editing';
  assert.equal((await send()).dispatchRejected, 'native_steer_queue_unavailable');
  delete target.editingQueueItemId;
  assert.deepEqual(plain(await send()), { queueId: 'native-queue-1' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, thread);
  assert.equal(sent[0].options.ignoreQueuing, false);
});

test('native send refuses settings that changed after the confirmed selection', async () => {
  const { api, sent, target } = setup();
  const send = settings => api.nativeSessionAction('cursor', thread, 'send', { when: 'now', requireActive: true,
    requestId: 'send-selected-tuple', settings, text: 'fixture prompt' });
  const settings = { model: 'grok-4.7', effort: 'high' };
  assert.equal((await send(settings)).dispatchRejected, 'native_settings_receipt_unconfirmed');
  target.modelConfig.selectedModels = [{ modelId: 'native-grok-id', parameters: [{ id: 'reasoning_effort', value: 'medium' }] }];
  assert.equal((await send(settings)).dispatchRejected, 'native_settings_receipt_unconfirmed');
  assert.equal(sent.length, 0);
  target.modelConfig.selectedModels[0].parameters[0].value = 'high';
  assert.equal(await send(settings), true);
  assert.equal(sent.length, 1);
});


const steerPrompt = 'steer request text';
const runId = 'original-generation';
const requestId = 'queue-steer-request';
const enqueue = (api, fields = {}) => api.nativeSessionAction('cursor', thread, 'send',
  { when: 'queue', requireActive: true, requestId, steerGenerationId: runId, text: steerPrompt, ...fields });
const steer = (api, fields = {}) => api.nativeSessionAction('cursor', thread, 'queueSteer',
  { id: 'native-queue-1', runId, turnId: 'parent-message', requestId, text: steerPrompt, ...fields });

test('shared page queueSteer consumes only the queue item introduced by the same request', async () => {
  const { api, queued, promotions, clicks, bubbles } = setup();
  queued.push({ id: 'older-item-same-text', query: steerPrompt });
  assert.deepEqual(plain(await enqueue(api)), { queueId: 'native-queue-1' });
  assert.equal((await steer(api, { id: 'older-item-same-text' })).reason, 'native_steer_queue_binding_unconfirmed');
  assert.equal((await steer(api, { requestId: 'unrelated-operation' })).reason, 'native_steer_queue_binding_unconfirmed');
  assert.equal((await steer(api, { text: 'changed text' })).reason, 'native_steer_queue_binding_unconfirmed');
  assert.equal(promotions.length, 0);
  const expected = { threadId: thread, queueId: 'native-queue-1', generationId: runId,
    messageId: 'message-from-native-queue-1', messageRequestId: '',
    delivery: { kind: 'promoting_to_steer', injectionId: 'native-queue-1', expectedRunId: runId, messageId: 'message-from-native-queue-1' } };
  const outcome = await steer(api);
  assert.deepEqual(plain(outcome), expected, JSON.stringify({ queue: queued, bubble: bubbles.get(expected.messageId) }));
  assert.deepEqual(clicks, [expected.queueId]);
  assert.deepEqual(promotions, [expected.queueId]);
  assert.equal(bubbles.get(expected.messageId).isOptimistic, false);
  assert.equal(await enqueue(api), true);
  assert.equal((await steer(api)).reason, 'native_steer_queue_item_unavailable');
  assert.deepEqual(queued, [{ id: 'older-item-same-text', query: steerPrompt }]);
  assert.deepEqual(promotions, [expected.queueId]);
});

for (const factor of [2, 5, 10]) {
  test(`Cursor steers once when its native queue delivery takes ${factor}x as many renderer ticks`, async () => {
    const { api, state, clicks, promotions } = setup();
    state.deliveryTicks = factor * 3;
    assert.deepEqual(plain(await enqueue(api)), { queueId: 'native-queue-1' });
    const receipt = await steer(api);
    assert.equal(receipt.generationId, runId);
    assert.equal(receipt.messageId, 'message-from-native-queue-1');
    assert.deepEqual(clicks, ['native-queue-1']);
    assert.deepEqual(promotions, ['native-queue-1']);
  });
}

test('page refuses Interrupt and ambiguous enqueue evidence; ordinary queueSteer entrypoint remains usable', async () => {
  const { api, sent, state, promotions, queued } = setup();
  assert.equal((await enqueue(api, { when: 'now' })).dispatchRejected, 'native_steer_queue_unavailable');
  assert.equal(sent.length, 0);
  state.ambiguous = state.capabilitySettles = true;
  assert.equal(await enqueue(api), true);
  assert.equal((await steer(api)).reason, 'native_steer_queue_binding_unconfirmed');
  assert.equal(promotions.length, 0);
  const legacy = await api.nativeSessionAction('cursor', thread, 'queueSteer', { id: 'concurrent-same-text', runId });
  assert.deepEqual(plain(legacy), { generationId: runId, messageId: 'message-from-concurrent-same-text' });
  assert.deepEqual(queued.map(item => item.id), ['native-queue-1']);
});

test('the bare promotion reproduces rong hang and public Steer cannot ACK an optimistic bubble', async () => {
  const { api, target, state, promotions, clicks, queued, bubbles } = setup();
  assert.deepEqual(plain(await enqueue(api)), { queueId: 'native-queue-1' });
  target.chatGenerationUUID = 'different-generation';
  assert.deepEqual(plain(await steer(api)), { reason: 'native_turn_changed', stillQueued: true });
  assert.equal(promotions.length, 0);
  assert.equal(queued[0].id, 'native-queue-1');
  target.chatGenerationUUID = runId;
  state.nativeStalls = true;
  // B3 retains the exact promotion identity for a later read. The optimistic bubble still cannot ACK.
  assert.deepEqual(plain(await steer(api)), { reason: 'native_steer_receipt_unconfirmed',
    threadId: thread, queueId: 'native-queue-1', stillQueued: true, messageId: 'message-from-native-queue-1',
    delivery: { kind: 'promoting_to_steer', expectedRunId: runId, injectionId: 'native-queue-1',
      messageId: 'message-from-native-queue-1' } });
  assert.deepEqual(clicks, ['native-queue-1']);
  assert.deepEqual(promotions, ['native-queue-1']);
  assert.equal(queued[0].id, 'native-queue-1');
  assert.deepEqual(bubbles.get('message-from-native-queue-1'), { bubbleId: 'message-from-native-queue-1',
    requestId: '', type: 1, text: steerPrompt, isSteer: true, isOptimistic: true });
  assert.equal((await steer(api)).reason, 'native_steer_queue_item_unavailable');
  assert.equal(promotions.length, 1);
});

test('only one mounted enabled Steer is eligible and the row/generation are checked again after hover', async () => {
  const { api, target, state, clicks } = setup();
  assert.deepEqual(plain(await enqueue(api)), { queueId: 'native-queue-1' });
  assert.deepEqual(plain(await steer(api, { phase: 'hover' })), { hover: { x: 20, y: 10 } });
  state.noSteerControl = true;
  assert.equal((await steer(api)).reason, 'native_steer_control_unavailable');
  state.noSteerControl = false;
  state.duplicateControl = true;
  assert.equal((await steer(api)).reason, 'native_steer_control_unavailable');
  state.duplicateControl = false;
  state.disabledControl = true;
  assert.equal((await steer(api)).reason, 'native_steer_control_unavailable');
  state.disabledControl = false;
  assert.deepEqual(plain(await steer(api, { phase: 'ready' })), { ready: true });
  state.active = 'other-thread';
  assert.equal((await steer(api)).reason, 'native_window_context_changed');
  state.active = thread;
  target.chatGenerationUUID = 'after-hover';
  assert.equal((await steer(api)).reason, 'native_turn_changed');
  assert.equal(clicks.length, 0);
});

test('a reset native promotion cannot supply an identity for late reconciliation', async () => {
  const { api, state, clicks, promotions, queued } = setup();
  assert.deepEqual(plain(await enqueue(api)), { queueId: 'native-queue-1' });
  state.nativeStalls = state.resetDelivery = true;
  assert.deepEqual(plain(await steer(api)), { reason: 'native_steer_receipt_unconfirmed',
    messageId: 'message-from-native-queue-1', stillQueued: true });
  assert.equal(queued[0].delivery, undefined);
  assert.deepEqual(clicks, ['native-queue-1']);
  assert.deepEqual(promotions, ['native-queue-1']);
});

test('native queue delivery never promotes an ambiguous, wrong-queue or wrong-generation proof into ACK', async () => {
  for (const fields of [{ injectionId: 'other-queue-id' }, { deliveryRun: 'other-generation' },
    { kind: 'dispatching' }, { duplicateMessage: true }, { requestId: 'other-generation' }, { requestId: undefined },
    { changeGeneration: true }]) {
    const { api, state } = setup();
    Object.assign(state, fields);
    assert.deepEqual(plain(await enqueue(api)), { queueId: 'native-queue-1' });
    const result = await steer(api);
    assert.equal(result.reason, 'native_steer_receipt_unconfirmed', JSON.stringify(fields));
  }
});

function reply(target) {
  target.fullConversationHeadersOnly.push({ bubbleId: 'original-reply', type: 2 });
  target.conversationMap['original-reply'] = { bubbleId: 'original-reply', type: 2, text: 'reported marker', requestId: runId };
}

function successor(target) {
  target.status = 'generating';
  target.chatGenerationUUID = target.latestChatGenerationUUID = 'successor-generation';
  target.fullConversationHeadersOnly.push({ bubbleId: 'successor-user', type: 1 }, { bubbleId: 'successor-reply', type: 2 });
  target.conversationMap['successor-reply'] = { bubbleId: 'successor-reply', type: 2, text: 'different result', requestId: 'successor-generation' };
}

test('only a witnessed native terminal state survives successor generation for the exact parent message', async () => {
  const { api, target, state, tick } = setup();
  await enqueue(api);
  assert.equal((await steer(api)).generationId, runId);
  reply(target);
  const result = () => api.cursorSteeredTurnTerminal(thread, 'parent-message', runId);
  tick();
  assert(!result(), 'assistant reply while active does not prove terminal');
  target.chatGenerationUUID = '';
  target.status = 'completed';
  state.waiting = true;
  tick();
  assert(!result(), 'native waiting blocks completion');
  state.waiting = false;
  tick();
  successor(target);
  assert.deepEqual(plain(result()), { threadId: thread, messageId: 'parent-message', generationId: runId,
    status: 'completed', user: 'original starting prompt', text: 'reported marker' });
  assert(!api.cursorSteeredTurnTerminal(thread, 'successor-user', runId));
});

test('a successor after an unconfirmed terminal leaves the original without a witness', async () => {
  const { api, target, tick } = setup();
  await enqueue(api);
  assert.equal((await steer(api)).generationId, runId);
  reply(target);
  tick();
  successor(target);
  tick();
  assert(!api.cursorSteeredTurnTerminal(thread, 'parent-message', runId));
});


test('Cursor Plan rebuilds the original AskQuestion from headers when its pending map is empty', async () => {
  const { api, target, state }=setup();
  const toolCallId='question-call',bubbleId='plan-question-bubble';
  const bubble={name:'ask_question',toolCallId,status:'completed',additionalData:{status:'pending'},
    params:{questions:[{id:'choice',prompt:'Choose an option',options:[{id:'one',label:'QA_ONE'}]}]}};
  let decided=false;
  target.capabilities.push({
    getPendingUserDecisionGroup:()=>()=>decided?[]:[{toolCallId,blocking:true,startedAt:0}],
    getPendingDecisionBubbleIdForToolCall:()=>undefined,
    decisionBubbleIdForToolCall:id=>id===toolCallId?bubbleId:undefined,
    getBubbleDataByToolCallId:id=>id===toolCallId?bubble:null,
    getBubbleData:id=>id===bubbleId?bubble:null,
    rejectToolCall(id){assert.equal(id,toolCallId);decided=true;bubble.userDecision='rejected';},
  });
  target.fullConversationHeadersOnly.push({bubbleId,type:2,grouping:{toolCallId}});
  target.status='completed';
  target.chatGenerationUUID='';
  target.conversationActionManager=null;
  state.active='other-thread';
  assert.equal(api.cursorNativeQuestions(thread,true),null);
  state.active=thread;
  assert.equal(api.cursorNativeQuestions(thread,true)?.id,toolCallId);
  assert.equal(await api.nativeSessionAction('cursor',thread,'question',{id:toolCallId,part:'skip'}),true);
  assert.equal(api.cursorNativeQuestions(thread,true),null);
});

test('returning to the owning Cursor session restores its pending question before the action manager reattaches', () => {
  const { api, target, state } = setup();
  const question = { name: 'ask_question', params: { questions: [{ id: 'color', prompt: 'Which color?',
    options: [{ id: 'blue', label: 'Blue' }] }] } };
  target.capabilities.push({
    getPendingUserDecisionGroup: () => () => [{ toolCallId: 'question-id' }],
    getBubbleDataByToolCallId: id => id === 'question-id' ? question : null,
    getPendingDecisionBubbleIdForToolCall: () => 'bubble-id',
  });
  target.fullConversationHeadersOnly.push({ bubbleId: 'bubble-id', type: 2 });
  target.chatGenerationUUID = '';
  target.conversationActionManager = null;
  state.active = 'other-thread';
  assert.equal(api.cursorNativeQuestions(thread, true), null);
  state.active = thread;
  assert.equal(api.cursorNativeQuestions(thread, true).id, 'question-id');
  target.fullConversationHeadersOnly.push({ type: 1, bubbleId: 'new-user' });
  assert.equal(api.cursorNativeQuestions(thread, true), null);
});

test('Cursor image receipt reads selectedImages from a confirmed bubble before any mounted picture', async () => {
  const { api, target, state } = setup();
  const bubbleId = 'd2d7811d-48dd-4579-b3b0-59db55381803';
  // Successful v568 native sample b7d2ee63: top-level images is [], the
  // attachment is persisted in context.selectedImages, not in the DOM echo.
  const bubble = { bubbleId, type: 1, text: '', images: [], isOptimistic: true,
    context: { selectedImages: [{ uuid: 'qa-image', path: '/qa/pixel.png',
      dimension: { width: 16, height: 16 }, loadedAt: 1001, addedWithoutMention: true }] } };
  target.fullConversationHeadersOnly = [{ type: 1, bubbleId }];
  target.conversationMap = { [bubbleId]: bubble };
  const receipt = () => api.nativeSessionInfo('cursor', thread, 'imageReceipt');
  assert.deepEqual(plain((await receipt()).human), []);
  bubble.isOptimistic = false;
  const [accepted] = (await receipt()).human;
  assert.equal(accepted.i, bubbleId);
  assert.deepEqual(plain(accepted.images), ['/qa/pixel.png']);
  state.active = 'other-thread';
  assert.equal(await receipt(), null);
});

test('image-only Cursor completion requires the original native generation and final timing', () => {
  const { api, target, state } = setup();
  const user = target.conversationMap['parent-message'];
  Object.assign(user, { text: '', context: { selectedImages: [{ path: '/qa/image.png' }] } });
  target.fullConversationHeadersOnly[0].startedAtMs = 1000;
  target.fullConversationHeadersOnly.push({ bubbleId: 'image-answer', type: 2 });
  const final = target.conversationMap['image-answer'] = {
    bubbleId: 'image-answer', type: 2, text: '', requestId: runId, completedAtMs: 2000,
  };
  const timestamp = () => api.cursorImageCompletionAt(thread, target);
  assert.equal(timestamp(), 0, 'the original generation is still active');
  target.chatGenerationUUID = '';
  state.waiting = true;
  assert.equal(timestamp(), 0, 'an unresolved native request is still pending');
  state.waiting = false;
  final.requestId = 'next-generation';
  assert.equal(timestamp(), 0, 'a different reply cannot settle the image');
  final.requestId = runId;
  assert.equal(timestamp(), 2000);
  delete final.completedAtMs;
  assert.equal(timestamp(), 0, 'absence of a native completion timestamp is not a terminal receipt');
});

test('Cursor project creation writes and refreshes workspace placement before opening the PWA composer', async () => {
  const { api, creation } = setup();
  await assert.rejects(api.nativeSessionAction('cursor', thread, 'createProjectChat', '/qa/different'), /尚未确认所选项目/);
  assert.deepEqual(creation, []);
  assert.equal(await api.nativeSessionAction('cursor', thread, 'createProjectChat', project), 'native-generated-id');
  assert.deepEqual(creation.map(([action]) => action), ['create','persist','sync','open']);
  assert.equal(creation[1][2].workspaceIdentifier.uri.path, project);
  assert.equal(creation[3][1], creation[0][1]);
});

test('Cursor native creation records its ID before persistence and reuses the failed receipt without creating again', async () => {
  const { api, state, creation } = setup();
  const request = { requestId: 'cursor-creation-fixture', threadId: 'requested-native',
    title: 'isolated fixture', root: project, role: 'main',
    workspacePlacement: { id: 'qa-workspace', uri: { scheme: 'file', path: project } } };
  state.failCreationPersistence = true;
  const attempt = () => api.nativeSessionAction('cursor', thread, 'create', request);
  await assert.rejects(attempt(), /placement write failed/);
  const observed = await api.nativeSessionInfo('cursor', thread, 'creation', request.requestId);
  assert.equal(observed.status, 'created_context_pending');
  assert.equal(observed.nativeThreadId, request.threadId);
  state.failCreationPersistence = false;
  await assert.rejects(attempt(), /placement write failed/);
  assert.deepEqual(creation.map(([action]) => action), ['create','persist']);

  const bound = await api.nativeSessionAction('cursor', thread, 'create', {
    ...request, requestId: 'cursor-another-creation-fixture', threadId: 'another-native',
  });
  assert.equal(bound.cwd, project);
  assert.equal(bound.threadId, 'another-native');
  assert.deepEqual(creation.map(([action]) => action), ['create','persist','create','persist','sync']);
});
