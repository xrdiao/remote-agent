import fs from 'node:fs/promises';
import path from 'node:path';

export async function workerRegistries(files) {
  const profiles = new Set(), ports = new Set();
  const workers = [];
  let appUrl;
  for (const file of files) {
    const registry = JSON.parse(await fs.readFile(file, 'utf8'));
    const profile = await fs.realpath(registry.browser.profile);
    const port = Number(registry.browser.port);
    appUrl ??= registry.appUrl;
    if (registry.appUrl !== appUrl) throw Error('并行配对入口必须指向同一个候选服务');
    if (profiles.has(profile) || ports.has(port) || !Number.isInteger(port) || port < 1 || port > 65535)
      throw Error('并行配对入口需要各自的 Chrome profile 和调试端口');
    profiles.add(profile); ports.add(port);
    workers.push(path.resolve(file));
  }
  return workers;
}

export function workerLimit(requested, profiles) {
  return Math.min(requested, profiles);
}

const caseKey = test => `${test.app || 'shared'}/${test.id}`;
const scheduledStates = new Set(['passed', 'failed', 'blocked', 'not-run', 'unsupported', 'manual', 'unknown']);
const durationByMode = { read: 4000, write: 8000, generate: 30000, stress: 60000, manual: 0 };
const historyPriority = { fail: 0, failed: 0, pass: 1, passed: 1, blocked: 2, not_tested: 2, 'not-run': 2 };
const caseSetKey = tests => tests.map(caseKey).sort().join('\n');

function recordDuration(samples, key, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return;
  if (!samples.has(key)) samples.set(key, []);
  samples.get(key).push(duration);
}
function median(samples) {
  return samples?.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)];
}

export function poolPlan(selected, { histories = [], describe = test => test.schedule } = {}) {
  const durations = new Map(), workflowDurations = new Map(), priorities = new Map();
  for (const report of histories) {
    for (const row of report.matrix || report.results || []) {
      const priority = historyPriority[String(row.status).toLowerCase()];
      if (priority != null) priorities.set(caseKey(row), priority);
    }
    for (const row of report.results || report.matrix || []) recordDuration(durations, caseKey(row), row.durationMs);
    for (const run of report.runs || report.workers || []) {
      if (!Array.isArray(run.cases) || !run.cases.length) continue;
      const key = caseSetKey(run.cases.map(([id, app]) => ({ id, app })));
      recordDuration(workflowDurations, key, run.durationMs ?? run.wallMs);
    }
  }
  const groups = new Map(), cases = new Map();
  for (const test of selected) {
    const meta = describe(test) || {};
    const id = caseKey(test);
    if (cases.has(id)) throw Error(`用例重复登记：${id}`);
    const key = `${test.app || 'shared'}-${meta.workflow || test.id}`;
    if (!groups.has(key)) groups.set(key, { key, tests: [], dependsOn: new Set(), priority: Infinity, estimatedMs: 0 });
    const group = groups.get(key);
    group.tests.push(meta === test.schedule ? test : { ...test, schedule: meta });
    group.estimatedMs += median(durations.get(id)) ?? meta.estimatedMs ?? durationByMode[test.mode] ?? 0;
    group.priority = Math.min(group.priority, meta.priority ?? priorities.get(id) ?? 1);
    cases.set(id, { group, test, meta });
  }
  for (const { group, test, meta } of cases.values()) {
    for (const id of meta.dependsOn || []) {
      const dependency = cases.get(id.includes('/') ? id : caseKey({ app: test.app, id }));
      if (dependency && dependency.group !== group) group.dependsOn.add(dependency.group.key);
    }
  }
  return [...groups.values()].map(group => ({ ...group, dependsOn: [...group.dependsOn],
    estimatedMs: median(workflowDurations.get(caseSetKey(group.tests))) ?? group.estimatedMs }));
}

export async function runSchedule({ scheduler = 'pool', selected, tasks, workers, execute, stop, onProgress }) {
  if (scheduler !== 'pool') throw Error('scheduler 应为 pool');
  const plan = tasks || poolPlan(selected);
  const clock = performance.now(), epoch = Date.now();
  const now = () => performance.now() - clock;
  const iso = elapsed => new Date(epoch + elapsed).toISOString();
  const timeline = [], states = new Map(), registered = new Set();
  const slots = workers.map(worker => ({ worker, active: null, unavailableAt: null, activeMs: 0, count: 0, idle: [], idlePeriod: null }));
  if (!slots.length || workers.some(worker => worker.id == null) || new Set(workers.map(worker => worker.id)).size !== slots.length)
    throw Error('Worker 身份缺失或重复');
  let peakConcurrency = 0, progressError;
  for (const [order, task] of plan.entries()) {
    if (states.has(task.key)) throw Error(`任务重复登记：${task.key}`);
    for (const test of task.tests) {
      const key = caseKey(test);
      if (registered.has(key)) throw Error(`用例重复登记：${key}`);
      registered.add(key);
    }
    states.set(task.key, { task, order, worker: null, status: 'queued',
      queuedAt: iso(0), startedAt: null, endedAt: null, waits: [], activities: [], result: null });
  }

  function publish(phase, state, time, details = {}) {
    const event = { phase, at: iso(time), elapsedMs: time, task: state.task.key, worker: state.worker?.id ?? null, ...details };
    timeline.push(event);
    try { onProgress?.(event); }
    catch (error) { progressError ??= error?.message || String(error); }
  }
  const period = (reason, startMs, details) => ({ reason, startMs, ...(details == null ? {} : { details }) });
  function closePeriod(list, current, endMs) {
    if (current) list.push({ ...current, endMs, durationMs: endMs - current.startMs });
  }
  function waitFor(state, reason, details) {
    if (state.waitPeriod?.reason === reason && state.waitPeriod?.details === details) return;
    const time = now();
    closePeriod(state.waits, state.waitPeriod, time);
    state.waitPeriod = period(reason, time, details);
    publish('waiting', state, time, { reason, details });
  }
  function idle(slot, reason, time) {
    if (slot.idlePeriod?.reason === reason) return;
    closePeriod(slot.idle, slot.idlePeriod, time);
    slot.idlePeriod = reason ? period(reason, time) : null;
  }
  function finish(state, status, result, reason, time = now()) {
    closePeriod(state.waits, state.waitPeriod, time);
    closePeriod(state.activities, state.activity, time);
    delete state.waitPeriod;
    delete state.activity;
    state.status = status;
    state.durationMs = state.startMs == null ? 0 : time - state.startMs;
    state.endedAt = iso(time);
    state.result = result;
    if (reason) state.reason = reason;
    publish('finished', state, time, { status, reason, exit: result?.exit, evidence: result?.file });
  }
  const running = new Map();
  function launch(state, slot) {
    const start = now();
    closePeriod(state.waits, state.waitPeriod, start);
    delete state.waitPeriod;
    idle(slot, null, start);
    state.worker = slot.worker;
    state.status = 'running';
    state.startMs = start;
    state.startedAt = iso(start);
    slot.active = state;
    slot.count++;
    const run = Promise.resolve().then(() => execute(state.task, slot.worker, (reason, details) => {
      const time = now();
      if (Number.isFinite(details?.durationMs) && details.durationMs >= 0) {
        const startMs = Math.max(start, time - details.durationMs);
        closePeriod(state.activities, period(reason, startMs, details), time);
      } else {
        closePeriod(state.activities, state.activity, time);
        state.activity = period(reason, time, details);
      }
      publish('activity', state, time, { reason, details });
    })).then(result => {
      const status = scheduledStates.has(result?.status) ? result.status : 'failed';
      const reason = result?.reason || (status !== result?.status ? '执行器未提供有效任务结果' : undefined);
      const time = now();
      if (result?.workerUnavailable) slot.unavailableAt = time;
      finish(state, status, result ?? null, reason, time);
    }, error => {
      finish(state, 'failed', null, error?.message || String(error));
    }).finally(() => {
      slot.activeMs += state.durationMs;
      slot.active = null;
      running.delete(state.task.key);
    });
    running.set(state.task.key, run);
    peakConcurrency = Math.max(peakConcurrency, running.size);
    publish('started', state, start);
  }

  for (const state of states.values()) publish('queued', state, 0, {
    dependsOn: state.task.dependsOn || [], estimatedMs: state.task.estimatedMs, priority: state.task.priority,
  });
  for (const slot of slots) idle(slot, 'queued', 0);
  const signal = stop?.signal, wake = Promise.withResolvers();
  const stopped = () => stop?.requested?.() || signal?.aborted;
  const stopReason = () => typeof signal?.reason === 'string' ? signal.reason : '用户停止后续任务';
  signal?.addEventListener('abort', wake.resolve, { once: true });
  try {
    while (true) {
      const pending = [...states.values()].filter(state => state.status === 'queued');
      if (!pending.length && !running.size) break;
      const ready = [];
      for (const state of pending) {
        const dependencies = state.task.dependsOn || [];
        const failed = dependencies.find(key => !states.has(key) || !['queued', 'running', 'passed'].includes(states.get(key).status));
        if (stopped()) finish(state, 'not-run', null, stopReason());
        else if (failed) finish(state, 'blocked', null, `前置任务 ${failed}：${states.get(failed)?.status || '未登记'}`);
        else if (!slots.some(slot => slot.unavailableAt == null)) finish(state, 'blocked', null, '没有可用的配对 Worker');
        else if (dependencies.some(key => states.get(key).status !== 'passed'))
          waitFor(state, 'dependency', dependencies.filter(key => states.get(key).status !== 'passed').join(', '));
        else ready.push(state);
      }
      ready.sort((a, b) => (a.task.priority ?? 1) - (b.task.priority ?? 1) || (b.task.estimatedMs ?? 0) - (a.task.estimatedMs ?? 0) || a.order - b.order);
      for (const state of ready) {
        const slot = slots.find(slot => !slot.active && slot.unavailableAt == null);
        if (slot) launch(state, slot);
        else waitFor(state, 'worker');
      }
      const waiting = pending.filter(state => state.status === 'queued');
      const idleReason = stopped() ? 'stopping' : waiting.length ? 'dependency' : 'draining';
      for (const slot of slots) if (!slot.active && slot.unavailableAt == null) idle(slot, idleReason, now());
      if (running.size) {
        const wakeups = [...running.values()];
        if (signal && !stopped()) wakeups.push(wake.promise);
        await Promise.race(wakeups);
      } else if (waiting.length && waiting.length === pending.length) {
        for (const state of waiting) finish(state, 'blocked', null, '任务依赖无法推进');
      }
    }
  } finally { signal?.removeEventListener('abort', wake.resolve); }

  const wallClockMs = now(), activeWorkerMs = slots.reduce((total, slot) => total + slot.activeMs, 0);
  const availableWorkerMs = slots.reduce((total, slot) => total + (slot.unavailableAt ?? wallClockMs), 0);
  const waitMs = {}, activityMs = {};
  const results = [...states.values()].map(({ task, worker, status, result, reason, queuedAt, startedAt, endedAt, durationMs, waits, activities }) => {
    for (const { reason, durationMs } of waits) waitMs[reason] = (waitMs[reason] || 0) + durationMs;
    for (const { reason, durationMs } of activities) activityMs[reason] = (activityMs[reason] || 0) + durationMs;
    return { task, worker, status, result, reason, queuedAt, startedAt, endedAt, durationMs, waits, activities };
  });
  return { results, timeline, metrics: { wallClockMs, peakConcurrency, averageConcurrency: activeWorkerMs / wallClockMs,
    utilization: activeWorkerMs / availableWorkerMs, activeWorkerMs, availableWorkerMs, waitMs, activityMs, progressError,
    workers: slots.map(slot => {
      const availableMs = slot.unavailableAt ?? wallClockMs;
      idle(slot, null, availableMs);
      return { id: slot.worker.id, tasks: slot.count, availableMs, activeMs: slot.activeMs, idleMs: Math.max(0, availableMs - slot.activeMs),
        unavailableAt: slot.unavailableAt == null ? null : iso(slot.unavailableAt), idle: slot.idle };
    }),
  } };
}

export async function recheckPlan(selected, file) {
  if (!file) return selected;
  const report = JSON.parse(await fs.readFile(file, 'utf8'));
  const rows = report.matrix || report.results;
  if (!Array.isArray(rows)) throw Error('增量报告缺少用例列表');
  const keys = new Set(rows.filter(row => ['FAIL','BLOCKED','NOT_TESTED','failed','blocked','not-run'].includes(row.status))
    .map(row => `${row.app || 'shared'}/${row.id}`));
  return selected.filter(test => keys.has(`${test.app || 'shared'}/${test.id}`));
}

export function stopAtBoundary() {
  const stop = new AbortController();
  const mark = () => stop.abort('用户停止后续任务');
  process.on('SIGINT', mark); process.on('SIGTERM', mark);
  return { requested: () => stop.signal.aborted, signal: stop.signal, request: reason => stop.abort(reason),
    close() { process.off('SIGINT', mark); process.off('SIGTERM', mark); } };
}
