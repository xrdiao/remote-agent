import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const { createTaskDiagnosticStore } = await import(pathToFileURL(path.join(process.env.CANDIDATE, 'server/agent/task-diagnostics.mjs')));
const directory = path.join(os.homedir(), 'diagnostic-storage');
const day = 86_400_000;

test('task diagnostics retain a bounded ring across restart; retirable days and operation aliases stay owner-scoped', () => {
  let now = Date.UTC(2026, 11, 3), storage = createTaskDiagnosticStore(directory, { capacity: 3, retentionDays: 2, now: () => now });
  const trace = { taskId: randomUUID(), operationId: randomUUID(), app: 'devin', threadId: 'acp/devin-cli/bevel-reptile', device: 'owner', source: 'mcp' };
  const cancel = { ...trace, operationId: randomUUID() };
  const query = { task_id: trace.taskId };
  assert.deepEqual(storage.read('owner', query), { traces: [] });
  assert.equal(fs.existsSync(directory), false);
  assert.throws(() => storage.read('owner', { ...query, operation_id: cancel.operationId }), { message: 'invalid_diagnostic_selector' });
  storage.write(trace, 'dispatch', { reason: 'dispatch_started' });
  storage.write(trace, 'submit', { reason: 'native_write_started' });
  storage.write(trace, 'submit', { reason: 'native_write_started' });
  storage.write(trace, 'receipt', {
    reason: 'raw private native error',
    prompt: 'PRIVATE_DIAGNOSTIC_TEST_PROMPT',
    authorization: 'SECRET_TOKEN_42',
    observed_message_ids: ['acp47', 'PRIVATE prompt after input', 'C:/Users/private.key', 'ghp_not_a_message_id'],
    native_turn_id: 4,
  });
  storage.write(cancel, 'cancel', { reason: 'native_cancel_confirmation_timeout' });
  storage.close();

  storage = createTaskDiagnosticStore(directory, { capacity: 3, retentionDays: 2, now: () => now });
  const read = (selector = query) => storage.read('owner', selector).traces[0]?.events;
  let events = read();
  assert.deepEqual(events.map(event => event.phase), ['submit', 'receipt', 'cancel']);
  assert.equal(events[1].reason, 'operation_failed');
  assert.equal(events[1].thread_id, trace.threadId);
  assert.equal(events[1].native_turn_id, 4);
  assert.deepEqual(events[1].observed_message_ids, ['acp47']);
  assert.deepEqual(read({ operation_id: trace.operationId }), events);
  assert.deepEqual(read({ operation_id: cancel.operationId }), events);
  assert.deepEqual(storage.read('other', query), { traces: [] });
  assert.deepEqual(storage.read('other', { operation_id: cancel.operationId }), { traces: [] });
  const raw = fs.readFileSync(path.join(directory, 'traces.sqlite'), 'utf8');
  assert(!/private native error|PRIVATE_DIAGNOSTIC_TEST_PROMPT|SECRET_TOKEN_42|private.key|ghp_not/.test(raw));

  now += day;
  storage.maintain();
  events = read();
  assert(events.every(event => event.archive_day === '2026-12-03'));
  storage.write(cancel, 'reconcile', { reason: 'reconcile_observed' });
  assert.equal(read().at(-1).archive_day, undefined);

  now += day;
  storage.maintain();
  assert.deepEqual(read({ operation_id: trace.operationId }), undefined);
  assert.deepEqual(read().map(event => event.phase), ['reconcile']);
  now += day;
  storage.maintain();
  assert.deepEqual(storage.read('owner', query), { traces: [] });
  storage.close();
});
