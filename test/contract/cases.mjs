import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases as scenarios } from './scenarios.mjs';

export async function startFixture() {
  const override = process.env.RA_CONTRACT_ADAPTER;
  const { createFixture } = await import(override ? pathToFileURL(resolve(override)).href : './js-fixture.mjs');
  return override ? createFixture({ extended: true }) : createFixture(undefined, { extended: true });
}

export function registerCases(fixture) {
  const cases = [];
  const test = (name, run) => cases.push({ name, run });
  const call = (...args) => fixture.call(...args);
  test('negotiates the supported version and rejects an unsupported version', async () => {
    const hello = await call('hello');
    assert.equal(hello.selected_version, 1);
    assert.match(hello.boot_generation, /^[0-9a-f-]{36}$/);
    await assert.rejects(call('hello', { supported_versions: [22] }), /unsupported_schema_version/);
    return [hello.selected_version, 'unsupported_schema_version'];
  });

  test('cancels a queued task and returns the same receipt for the same request key', async () => {
    const task_id = fixture.tasks.queued, client_request_id = 'contract-cancel';
    assert.equal((await call('get_task', { task_id })).task.state, 'QUEUED');
    const first = await call('cancel_task', { task_id, client_request_id });
    assert.equal(first.task.state, 'CANCELLED');
    const again = await call('cancel_task', { task_id, client_request_id });
    assert.equal(again.operation.operation_id, first.operation.operation_id);
    await assert.rejects(call('cancel_task', { task_id: fixture.tasks.other, client_request_id }), /operation_id_conflict/);
    const original = await call('operation_status', { action: 'cancel_task', client_request_id });
    assert.equal(original.operation.operation_id, first.operation.operation_id);
    assert.equal(original.current_task.state, 'CANCELLED');
    return [first.task.state, again.operation.operation_id === original.operation.operation_id, original.current_task.state, 'operation_id_conflict'];
  });

  test('projects old UNKNOWN without granting a retry or making the archived record hot', async () => {
    const task_id = fixture.tasks.unknown;
    const original = (await call('get_task', { task_id })).task;
    assert.equal(original.state, 'UNCONFIRMED');
    assert.equal(original.legacy.state, 'UNKNOWN');
    const archived = (await call('get_task', { task_id: fixture.tasks.archived })).task;
    assert.equal(archived.state, 'UNCONFIRMED');
    assert.equal(archived.archived, true);
    const page = await call('list_tasks', { state: 'UNCONFIRMED' });
    assert.deepEqual(page.tasks.map(row => row.task_id), [task_id]);
    const retry = await call('retry_task', { task_id, client_request_id: 'retry-unknown' });
    assert.equal(retry.operation.state, 'FAILED');
    assert.equal(retry.task, undefined);
    assert.equal((await call('get_task', { task_id })).task.state, 'UNCONFIRMED');
    return [original.state, original.legacy.state, archived.archived, page.tasks.length, retry.operation.state];
  });

  test('accounts for each source once and follows source revision', async () => {
    const app = 'devin';
    const report = { app, source: 'contract-fixture', source_generation: 'first', revision: 1, observed_at: Date.now(),
      holders: [{ id: 'reported-holder', thread_id: 'reported-thread', reserved: true, status: 'RUNNING' }], waiters: [], complete: true };
    assert.equal((await call('capacity_report', report)).recorded, true);
    assert.equal((await call('capacity_report', report)).recorded, false);
    assert.equal((await call('capacity_snapshot', { app })).capacity[0].inUse, 1);
    assert.equal((await call('capacity_report', { ...report, revision: 2, holders: [] })).recorded, true);
    return [report.revision, (await call('capacity_snapshot', { app })).capacity[0].inUse];
  });

  test('only one of simultaneous PWA and MCP reservations can hold the same native session', async () => {
    const request = { app: 'claude', action: 'reserve', source: 'contract-fixture',
      native_ref: { thread_id: 'one-native-session', project_path: fixture.project } };
    const names = ['pwa', 'mcp'];
    const answers = await Promise.all(names.map(name => call('dispatch_claim', { ...request,
      waiter_id: 'waiter-' + name, client_request_id: 'claim-' + name }, name)));
    assert.equal(answers.filter(row => row.admitted).length, 1);
    const chosen = answers.findIndex(row => row.admitted);
    assert.equal((await call('dispatch_claim', { app: request.app, source: request.source, action: 'release',
      client_request_id: 'release-original', claim_id: answers[chosen].claim_id }, names[chosen])).admitted, true);
    return answers.map(row => [row.admitted, row.reason || null]).sort();
  });

  test('retains separate native interaction observations and deduplicates by their exact ID', async () => {
    const original = { operation_id: fixture.operations.driver, task_id: fixture.tasks.driver, attempt_id: 'original-attempt' };
    for (const observation_id of ['permission-one', 'permission-two']) {
      const reply = await call('driver_report', { ...original, observation_id }, 'driver');
      assert.deepEqual(reply, { observation_id, recorded: true, duplicate: false });
    }
    const replay = await call('driver_report', { ...original, observation_id: 'permission-one' }, 'driver');
    assert.equal(replay.duplicate, true);
    await assert.rejects(call('driver_report', { ...original, attempt_id: 'other-attempt', observation_id: 'wrong' }, 'driver'), /identity/);
    return [replay, 'native_observation_identity_mismatch'];
  });

  test('restart changes boot generation and resolves the original dispatch without another native call', async () => {
    const original = { operation_id: fixture.operations.driver, task_id: fixture.tasks.driver, attempt_id: 'original-attempt' };
    const hello = await call('hello');
    const send = await call('driver_execute', original, 'driver');
    await fixture.restart();
    assert.notEqual((await call('hello')).boot_generation, hello.boot_generation);
    const readback = await call('driver_execute', original, 'driver');
    assert.deepEqual(readback, send);
    assert.equal(readback.executions, 1);
    return [send, readback];
  });

  test('imports legacy data with stable outbox event IDs and keeps its source bytes', async () => {
    const first = await call('event_read', { task_id: fixture.tasks.terminal });
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].name, 'task.completed');
    const live = await call('event_read', { task_id: fixture.tasks.terminal, cursor: first.cursor });
    assert.deepEqual(live.events, []);
    const reset = await call('event_read', { task_id: fixture.tasks.terminal, cursor: 'obsolete:0' });
    assert.equal(reset.cursor_reset, true);
    assert.equal(reset.snapshot[0].event_id, first.events[0].event_id);
    assert.equal(await fixture.legacyUnchanged(), true);
    return [first.events.map(row => row.name), live.events, reset.cursor_reset, reset.snapshot[0].event_id === first.events[0].event_id];
  });

  for (const entity of ['task', 'operation']) {
    const spec = JSON.parse(fs.readFileSync(new URL('../../schemas/kernel/' + entity + '.json', import.meta.url), 'utf8'));
    const graph = spec['x-transitions'];
    for (const from of Object.keys(graph)) for (const to of Object.keys(graph)) {
      test(entity + ' ' + from + ' → ' + to, async () => {
        const expected = from === to || graph[from].includes(to);
        const decision = await call('check_transition', { entity, from, to }).catch(error => error.code || error.message);
        assert.deepEqual(decision, expected ? { allowed: true } : 'invalid_' + entity + '_state_transition');
        return decision;
      });
    }
    test(entity + ' rejects an unknown state', async () => {
      const decision = await call('check_transition', { entity, from: Object.keys(graph)[0], to: 'INVALID' })
        .catch(error => error.code || error.message);
      assert.equal(decision, 'invalid_' + entity + '_state');
      return decision;
    });
  }
  for (const [name, run] of scenarios) test(name, () => run(fixture));
  return cases;
}
