import assert from 'node:assert/strict';
import test from 'node:test';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import * as adapter from '../../server/integrations/ra-mcp/task-adapter.mjs';
import { DRIVER_CONTRACT_VERSION, TaskAdapterError, assertDriverReceipt, assertDriverSendRequest, defineDriver,
  evidence, taskBinding } from '../../server/drivers/contract.mjs';

const noop = () => {};
const driver = () => ({
  contractVersion: DRIVER_CONTRACT_VERSION,
  runtime: { probe: noop, discover: noop },
  session: { listSessions: noop, readSession: noop, readHistory: noop, createSession: noop, manageSession: noop },
  submission: { send: noop },
  control: { cancel: noop, approve: noop, answerQuestion: noop },
  settings: { readSettings: noop, updateSettings: noop },
  events: { subscribe: noop },
});

test('the draft driver reuses Task Adapter error identity and binding/evidence', () => {
  assert.equal(TaskAdapterError, adapter.TaskAdapterError);
  assert.equal(evidence, adapter.evidence);
  assert.equal(taskBinding, adapter.taskBinding);
  const binding = taskBinding(agentDefinitions.codex, 'fixture', { window_id: 'backend', thread_id: 'thread', project: '/scope' });
  assert.deepEqual(evidence('submission', binding, { nativeMessageId: 'message', nativeQueueId: '' }),
    { kind: 'submission', source: binding.transportId, exactIds: { threadId: 'thread', nativeMessageId: 'message' } });
  assert.throws(() => taskBinding(agentDefinitions.codex, 'fixture', { window_id: 'backend', transportId: 'invalid' }),
    error => error instanceof TaskAdapterError && error.kind === 'binding_mismatch');
  for (const kind of ['unsupported', 'temporarily_unavailable', 'outcome_unknown', 'binding_mismatch', 'definitely_not_applied'])
    assert.equal(new TaskAdapterError(kind).outcomeUnknown, kind === 'outcome_unknown');
});

test('validate all driver groups without calling methods', () => {
  const input = driver();
  input.runtime.probe = () => assert.fail('registration called probe');
  const actual = defineDriver(input);
  assert.equal(actual, input);
  assert(Object.isFrozen(actual));
  for (const group of ['runtime', 'session', 'submission', 'control', 'settings', 'events']) {
    assert(Object.isFrozen(actual[group]));
    const invalid = driver();
    const [operation] = Object.keys(invalid[group]);
    delete invalid[group][operation];
    assert.throws(() => defineDriver(invalid), { message: 'Missing driver operation: ' + group + '.' + operation });
  }
  assert.throws(() => defineDriver({ ...driver(), contractVersion: -1 }), /Unsupported driver contract version/);
});

test('optional driver capabilities require complete queue methods and exact file hooks', () => {
  assert.throws(() => defineDriver(driver(), { nativeQueue: true }), /submission.readQueue/);
  assert.throws(() => defineDriver(driver(), { taskQueue: true }), /Tracked queue requires native queue/);
  assert.throws(() => defineDriver(driver(), { attachments: true }), /files.uploadAttachment/);
  assert.throws(() => defineDriver(driver(), { fileMentions: true }), /files.fileMentions/);
  const input = driver();
  input.submission.readQueue = noop;
  assert.throws(() => defineDriver(input), /must be provided together/);
  input.submission.queueAction = noop;
  input.files = { fileMentions: noop, uploadAttachment: noop };
  const actual = defineDriver(input, { nativeQueue: true, taskQueue: true, fileMentions: true, attachments: true });
  assert(Object.isFrozen(actual.files));
});

test('retain optional PWA UI and MCP ledger hook groups', () => {
  const input = driver();
  input.ui = { composer: { draft: noop } };
  input.ledger = { preflight: noop, requiresCommit: noop };
  assert.throws(() => defineDriver(input), /Invalid task ledger evidence hooks/);
  assert.throws(() => defineDriver({ ...driver(), ledger: { preflight: true } }), /Invalid task ledger evidence hooks/);
  input.ledger.commit = noop;
  assert(Object.isFrozen(defineDriver(input).ledger));
  assert(Object.isFrozen(input.ui));
});

test('one driver submission operation accepts start, steer and queue modes', () => {
  for (const mode of ['start', 'steer', 'queue']) {
    const request = { mode };
    assert.equal(assertDriverSendRequest(request), request);
  }
  assert.throws(() => assertDriverSendRequest({ mode: 'idle' }),
    error => error instanceof TaskAdapterError && error.kind === 'unsupported');
});

test('receipts preserve exact original IDs and distinguish submitted from unknown or refused', () => {
  const binding = taskBinding(agentDefinitions.codex, 'fixture', { window_id: 'backend', thread_id: 'thread' });
  const ids = { nativeRequestId: 'original', nativeMessageId: 'msg', nativeTurnId: 'turn', nativeQueueId: 'queue' };
  const proof = evidence('submission', binding, ids);
  const submitted = { outcome: 'submitted', binding, ids, proof };
  assert.equal(assertDriverReceipt(submitted), submitted);
  assert.throws(() => assertDriverReceipt({ ...submitted, proof: undefined }), /evidence/);
  assert.throws(() => assertDriverReceipt({ ...submitted, ids: { ...ids, nativeRequestId: 'retry' } }), /evidence/);
  assert.throws(() => assertDriverReceipt({ ...submitted, proof: { ...proof, source: 'window' } }), /evidence/);
  assert.throws(() => assertDriverReceipt({ ...submitted, ids: { taskId: 'only-local' } }), /native IDs/);
  assert.throws(() => assertDriverReceipt({ ...submitted, outcome: 'confirmed' }), /outcome/);
  assert.equal(assertDriverReceipt({ ...submitted, ids: {}, proof: evidence('creation', binding) }).outcome, 'submitted');
  for (const outcome of ['unknown', 'not_submitted']) {
    const receipt = { outcome, binding, ids: {}, reason: 'native_result_unavailable' };
    assert.equal(assertDriverReceipt(receipt), receipt);
    assert.throws(() => assertDriverReceipt({ ...receipt, reason: '' }), /reason/);
  }
});
