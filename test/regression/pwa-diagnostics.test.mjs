import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const base = process.env.CANDIDATE;
const url = file => pathToFileURL(path.join(base, file)).href;
const apiURL = url('server/http/api.mjs');
registerHooks({ load(sourceURL, context, next) {
  const loaded = next(sourceURL, context);
  if (sourceURL !== apiURL) return loaded;
  const source = String(loaded.source);
  assert(source.includes('return authenticateRequest(req);'));
  return { ...loaded, source: source.replace('return authenticateRequest(req);', 'return req.fixtureDevice;') };
} });
const { handleApi } = await import(apiURL);
const { CommandScheduler } = await import(url('server/ws/scheduler.mjs'));
const { markSendSubmitted } = await import(url('server/core/pwa-send-lifecycle.mjs'));
const { bindOperation, captureOperation, currentOperation, lookupOperations, OperationRegistry } = await import(url('server/core/pwa-registry.mjs'));
const { diagnosticEvent } = await import(url('server/agent/task-diagnostics.mjs'));

async function endpoint(params, fixtureDevice, method = 'GET') {
  const route = '/api/task-diagnostics';
  const req = { method, url: route + '?' + new URLSearchParams(params), headers: {}, socket: {}, fixtureDevice };
  let status, body;
  const res = { writeHead: value => { status = value; }, end: value => { body = JSON.parse(value); } };
  await handleApi(req, res, route);
  return { status, body };
}

test('PWA keeps original operation diagnostics through native acknowledgement and reads only for its paired device', async () => {
  const owner = { id: 'device-a', publicKey: true };
  const sel = 'devin|devin:fixture|acp/devin-cli/fixture';
  const operationId = randomUUID(), requestId = randomUUID();
  let sends = 0, resolveReceipt;
  const session = {
    app: 'devin', mode: 'chat', deviceId: owner.id, threadId: 'acp/devin-cli/fixture', windowId: 'devin:fixture',
    client: { readyState: 3 }, selectionKey: () => sel, clearNavigationResult() {},
    emit(message) { captureOperation(this, message); },
    async handle(message) {
      sends++;
      assert.equal(message.operationId, operationId);
      diagnosticEvent('baseline', { reason: 'baseline_read', baseline_message_ids: ['acp46'], prompt: message.text });
      markSendSubmitted();
      currentOperation().expectReceipt();
      resolveReceipt = bindOperation(() => {
        diagnosticEvent('receipt', { reason: 'readback_matched', observed_message_ids: ['acp47'], matched_message_ids: ['acp47'] });
        this.emit({ t: 'sent', sel, requestId, messageId: 'acp47', draft: message.text });
      });
    },
  };
  const commands = new CommandScheduler(session, () => true);
  const packet = { t: 'send', text: 'PRIVATE_PWA_TEXT', sel, operationId, requestId, submit: true };
  commands.accept(packet);
  await commands.drain();
  commands.accept(packet);
  resolveReceipt();
  assert.equal(sends, 1);
  lookupOperations(owner.id, session.client, [operationId], ['send']);

  const params = { operation_id: operationId };
  const result = await endpoint(params, owner);
  assert.equal(result.status, 200);
  const rows = result.body.traces[0].events;
  assert.deepEqual(rows.map(row => row.phase), ['dispatch', 'selection', 'baseline', 'submit', 'receipt', 'state', 'reconcile']);
  assert(rows.every(row => row.operation_id === operationId && row.app === 'devin' && row.thread_id === session.threadId));
  const acknowledgement = rows.find(row => row.phase === 'state');
  assert.equal(acknowledgement.native_message_id, 'acp47');
  assert.equal(acknowledgement.from, 'SUBMITTING');
  assert.equal(acknowledgement.to, 'ACKNOWLEDGED');
  assert(!JSON.stringify(result).includes(packet.text));
  assert.deepEqual(await endpoint(params, { ...owner, id: 'device-b' }), { status: 200, body: { traces: [] } });
  assert.equal((await endpoint(params, undefined)).status, 401);
  assert.equal((await endpoint({ task_id: operationId, ...params }, owner)).status, 400);
  assert.equal((await endpoint(params, owner, 'DELETE')).status, 405);
});

test('PWA stop diagnostics join the send only when the exact native turn has one owner', async () => {
  const registry = new OperationRegistry();
  const owner = { id: 'device-stop', publicKey: true };
  const threadId = randomUUID(), turnId = randomUUID(), operationId = randomUUID();
  const session = { app: 'codex', mode: 'chat', deviceId: owner.id, windowId: 'backend', threadId,
    selectionKey: () => 'codex|backend|' + threadId };
  const sel = session.selectionKey(), requestId = randomUUID();
  const { operation } = registry.begin(session, { t: 'send', operationId, requestId, sel });
  operation.emit({ t: 'sent', requestId, sel, turnId, messageId: 'native-message' });
  const stopId = randomUUID(), unrelated = randomUUID();
  registry.diagnostic(session, { t: 'stop', sel, operationId: stopId, expectedCodexTurnId: turnId });
  registry.diagnostic(session, { t: 'stop', sel, operationId: unrelated, expectedCodexTurnId: randomUUID() });

  const original = await endpoint({ operation_id: operationId }, owner);
  assert(original.body.traces[0].events.some(row => row.phase === 'cancel' && row.operation_id === stopId
    && row.expected_turn_id === turnId));
  assert(!original.body.traces[0].events.some(row => row.operation_id === unrelated));
  assert.deepEqual(await endpoint({ operation_id: stopId }, owner), original);
  const other = await endpoint({ operation_id: unrelated }, owner);
  assert.deepEqual(other.body.traces[0].events.map(row => row.operation_id), [unrelated]);

  const queuedId = randomUUID(), queueId = randomUUID();
  const queued = registry.begin(session, { t: 'send', operationId: queuedId, requestId, sel }).operation;
  queued.emit({ t: 'sent', requestId, sel, queued: true, queueId });
  const queuedRead = await endpoint({ operation_id: queuedId }, owner);
  const queueReceipt = queuedRead.body.traces[0].events.find(row => row.reason === 'queue_receipt');
  assert.equal(queueReceipt.queue_id, queueId);
  assert.equal(queueReceipt.native_queue_id, undefined);
});
