import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const override = process.env.RA_CONTRACT_ADAPTER;
const { createFixture } = await import(override ? pathToFileURL(resolve(override)).href : './js-fixture.mjs');
const fixture = await createFixture();
const call = (...args) => fixture.call(...args);
const taskStates = task => [task.task_id, task.state, task.legacy.state, task.legacy.phase, !!task.archived];
const trace = [];
try {
  const initial = await call('hello');
  trace.push(['hello', initial.selected_version]);
  for (const task_id of [fixture.tasks.queued, fixture.tasks.unknown, fixture.tasks.archived]) {
    trace.push(['get_task', taskStates((await call('get_task', { task_id })).task)]);
  }
  const unknown = await call('list_tasks', { state: 'UNCONFIRMED', limit: 5 });
  trace.push(['list_tasks', unknown.tasks.map(taskStates), unknown.matched, unknown.counts]);
  const request = { task_id: fixture.tasks.queued, client_request_id: 'trace-cancel' };
  const first = await call('cancel_task', request);
  const repeat = await call('cancel_task', request);
  trace.push(['cancel_task', first.operation.state, taskStates(first.task),
    first.operation.operation_id === repeat.operation.operation_id]);
  try { await call('cancel_task', { ...request, task_id: fixture.tasks.other }); }
  catch (error) { trace.push(['cancel_conflict', error.code || error.message]); }
  const attempt = { operation_id: fixture.operations.driver, task_id: fixture.tasks.driver, attempt_id: 'original-attempt' };
  for (const observation_id of ['request-one', 'request-two', 'request-one'])
    trace.push(['driver_report', await call('driver_report', { ...attempt, observation_id }, 'driver')]);
  const native = await call('driver_execute', attempt, 'driver');
  const restarted = performance.now();
  await fixture.restart();
  const after = await call('hello');
  const recoveryMs = performance.now() - restarted;
  const original = await call('driver_execute', attempt, 'driver');
  trace.push(['restart', after.boot_generation !== initial.boot_generation, native, original]);
  const events = await call('event_read', { task_id: fixture.tasks.terminal });
  trace.push(['event_read', events.events.map(row => [row.event_id.startsWith('evt_'),row.name,row.task_id])]);
  const stale = await call('event_read', { task_id: fixture.tasks.terminal, cursor: 'other-generation:2' });
  trace.push(['event_reset', stale.cursor_reset, stale.snapshot.map(row => events.events.some(previous => previous.event_id === row.event_id))]);
  const samples = [];
  for (let n = 0; n < 100; n++) {
    const before = performance.now();
    await call('list_tasks', { limit: 5 });
    samples.push(performance.now() - before);
  }
  samples.sort((a,b) => a-b);
  const childRss = await fixture.extraRss?.() ?? 0;
  console.log(JSON.stringify({ trace, duration: { list_p95_ms: samples[94], restart_ms: recoveryMs },
    rssKiB: { node: Math.round(process.memoryUsage().rss / 1024), rust: childRss } }));
} finally { await fixture.close(); }
