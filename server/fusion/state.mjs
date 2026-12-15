import { nativeConversationKey, sameNativeConversation } from '../session/identity.mjs';
import { dispatchQueueChanged, registerDispatchActivity } from '../core/driver.mjs';
import { assertNativeSessionUnclaimedByTask } from '../core/driver.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computerId } from '../../lib/auth.mjs';
import { normPath, pathKey, localFilePath } from '../../lib/platform.mjs';
import { windowsProjectPath } from '../../lib/platform/windows.mjs';
import { FusionStore } from '../core/clients.mjs';

export const FUSION_ACTIVE = ['running', 'waiting', 'recovering', 'stopping'];
export const NATIVE_UNSETTLED = ['preparing', 'submitting', 'running', 'unknown', 'stopping'];
const records = new WeakMap();
const dispatchObservers = new Map();

export function observeFusionDispatch(attemptId, check) {
  dispatchObservers.set(attemptId, check);
  return () => {
    if (dispatchObservers.get(attemptId) === check) dispatchObservers.delete(attemptId);
  };
}
const emptyOwner = Object.freeze({ current: '', runs: Object.freeze([]) });

function freeze(value) {
  const pending = [value];
  while (pending.length) {
    const object = pending.pop();
    if (!object || typeof object !== 'object' || Object.isFrozen(object)) continue;
    for (const child of Object.values(object)) if (child && typeof child === 'object') pending.push(child);
    Object.freeze(object);
  }
  return value;
}

export class FusionState {
  #owners = Object.create(null);
  #listeners = new Set();
  #pending;
  #writeError;
  constructor({ store = new FusionStore(), logger = console.error } = {}) {
    this.store = store;
    this.logger = logger;
    this.failures = new Map();
  }
  initialize() {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const owners = this.store.load((file, error, identity) => this.report('load', error, identity, file));
      const seen = new Map(), conflicts = new Set();
      const claim = (key, run) => {
        const previous = seen.get(key);
        if (previous && previous !== run) { conflicts.add(previous); conflicts.add(run); }
        seen.set(key, run);
      };
      for (const run of Object.values(owners).flatMap(owner => owner.runs)) {
        claim(JSON.stringify(['run', run.id]), run);
        if (!run.removedAt) for (const binding of run.bindings) {
          const key = nativeConversationKey(binding);
          if (key) claim(key, run);
        }
      }
      for (const run of conflicts) this.report('load', new Error('Fusion 工作台或原生会话的归属冲突'), run);
      for (const [deviceId, owner] of Object.entries(owners)) this.#owners[deviceId] = { current: owner.current,
        runs: owner.runs.filter(run => !conflicts.has(run)).map(run => this.#track(run)) };
    } catch (error) {
      this.startupError = error;
      this.report('load', error, {}, this.store.directory);
    }
  }
  #track(value) {
    const record = { state: this, value: freeze(value) };
    const run = new Proxy({}, {
      get: (_target, key) => record.value[key],
      ownKeys: () => Reflect.ownKeys(record.value),
      getOwnPropertyDescriptor: (_target, key) => Object.hasOwn(record.value, key)
        ? { enumerable: true, configurable: true, writable: false, value: record.value[key] } : undefined,
      set: () => false,
      deleteProperty: () => false,
    });
    records.set(run, record);
    return run;
  }
  report(stage, error, { deviceId, runId, id } = {}, file = '') {
    const identifier = value => typeof value === 'string' ? value.slice(0, 240) : '';
    deviceId = identifier(deviceId); runId = identifier(runId || id);
    // JSON parsing errors can quote raw file contents. Diagnostics only identify the record.
    const message = (error instanceof SyntaxError ? 'JSON 无法解析' : String(error?.message || error)).slice(0, 400);
    const key = JSON.stringify([stage, deviceId, runId, file]);
    const previous = this.failures.get(key);
    this.failures.set(key, { stage, deviceId, runId, file, message, at: Date.now() });
    if (previous?.message !== message) this.logger(`[Fusion] ${stage} ${[deviceId, runId, file].filter(Boolean).join(' ')} ${message}`);
  }
  assertReady() {
    if (!this.initialized) throw new Error('Fusion 尚未初始化');
    if (this.startupError) throw new Error('Fusion 状态目录无法读取，请检查 Relay 日志');
  }
  owner(deviceId) {
    const owner = this.#owners[deviceId];
    return owner ? { current: owner.current, runs: [...owner.runs] } : emptyOwner;
  }
  all({ removed = false } = {}) {
    return Object.values(this.#owners).flatMap(owner => owner.runs).filter(run => removed || !run.removedAt);
  }
  find(id) {
    this.assertReady();
    const run = this.all().find(row => row.id === id);
    if (run) return run;
    if ([...this.failures.values()].some(failure => failure.runId === id && failure.stage === 'load'))
      throw new Error('该 Fusion 工作台记录无法读取，原始文件已保留，请检查 Relay 日志');
    throw new Error('没有这个 Fusion 工作台，请重新选择');
  }
  #write(value, current) {
    if (this.#writeError) throw this.#writeError;
    const cleared = () => this.failures.delete(JSON.stringify(['write', value.deviceId, value.id, '']));
    const failed = error => {
      this.report('write', error, value);
      return Object.assign(new Error('Fusion 状态写入失败，请检查 Relay 日志', { cause: error }), { fusionStoreError: true });
    };
    try {
      const result = this.store.write(value, current, () => localDispatchActivity(value));
      if (typeof result?.then === 'function') {
        let pending;
        pending = result.then(cleared, error => { this.#writeError ||= failed(error); }).finally(() => {
          if (this.#pending === pending) this.#pending = undefined;
        });
        this.#pending = pending;
      } else cleared();
    } catch (error) {
      throw failed(error);
    }
  }
  hasPendingWrite() { return Boolean(this.#pending || this.#writeError); }
  async flush() {
    while (this.#pending) await this.#pending;
    if (this.#writeError) throw this.#writeError;
  }
  create(value) {
    this.assertReady();
    if (this.all({ removed: true }).some(run => run.id === value.id)
      || [...this.failures.values()].some(row => row.stage === 'load' && row.runId === value.id))
      throw new Error('这个 Fusion 工作台已存在或待恢复');
    const next = structuredClone(value);
    next.updated = Date.now(); next.revision++;
    this.#write(next, next.id);
    const run = this.#track(next);
    const owner = this.#owners[run.deviceId] ||= { current: '', runs: [] };
    owner.runs.push(run); owner.current = run.id;
    this.notify(run);
    return run;
  }
  select(deviceId, run) {
    this.assertReady();
    const record = records.get(run);
    if (record?.state !== this || run.removedAt) throw new Error('这个 Fusion 工作台已不可用');
    const owner = this.#owners[deviceId];
    if (owner?.current === run.id) return;
    if (deviceId === run.deviceId) this.#write(record.value, run.id);
    (this.#owners[deviceId] ||= { current: '', runs: [] }).current = run.id;
  }
  commit(run, edit) {
    const record = records.get(run);
    if (record?.state !== this) throw new Error('Fusion 工作台不属于此状态存储');
    const next = structuredClone(record.value);
    const result = edit(next);
    if (next.id !== run.id || next.deviceId !== run.deviceId || next.computer !== run.computer)
      throw new Error('不能改变 Fusion 工作台的原始身份');
    next.updated = Date.now(); next.revision++;
    const owner = this.#owners[run.deviceId], current = next.removedAt && owner.current === run.id ? '' : owner.current;
    for (const binding of next.bindings) {
      const coreProjection = binding.remote?.localCore === true && binding.role === 'worker'
        && record.value.bindings.some(old => old.id === binding.id && old.remote?.localCore === true && !old.threadId)
        && next.attempts.some(attempt => attempt.bindingId === binding.id && attempt.remoteTaskId
          && attempt.remoteTaskId === binding.remote.taskId && attempt.native?.threadId === binding.threadId);
      if (!coreProjection && !record.value.bindings.some(old => sameNativeConversation(old, binding)))
        assertNativeSessionUnclaimedByTask(binding);
    }
    const value = structuredClone(next);
    const previousActivity = this === fusionState ? localDispatchActivity(record.value) : [];
    this.#write(value, current);
    record.value = freeze(value);
    owner.current = current;
    if (next.removedAt) for (const selection of Object.values(this.#owners))
      if (selection.current === run.id) selection.current = '';
    this.notify(run);
    if (previousActivity.length) {
      const active = new Set(localDispatchActivity(value).filter(row => row.occupies !== false).map(row => row.id));
      for (const app of new Set(previousActivity.filter(row => !active.has(row.id)).map(row => row.app)))
        dispatchQueueChanged(app);
    }
    return result;
  }
  notify(run) {
    if (this.#pending) {
      void this.flush().then(() => this.notify(run), () => {});
      return;
    }
    if (this.#writeError) return;
    for (const listener of this.#listeners) {
      try { listener(run); } catch (error) { this.report('view', error, run); }
    }
  }
  subscribe(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
}

export const fusionState = new FusionState();
export const stateOfFusionRun = run => records.get(run)?.state || fusionState;
export const flushFusion = run => stateOfFusionRun(run).flush();
export const pendingFusionWrite = run => stateOfFusionRun(run).hasPendingWrite();
export const savedFusion = deviceId => fusionState.owner(deviceId);
export const findFusionRun = id => fusionState.find(id);
export const assertFusionReady = () => fusionState.assertReady();
export const allFusionRuns = options => fusionState.all(options);
export const commitFusion = (run, edit) => stateOfFusionRun(run).commit(run, edit);

export function localDispatchActivity(run) {
  if (run.removedAt) return [];
  const pending = run.agents.flatMap(agent => (agent.creations || [])
    .filter(creation => creation.status === 'creating')
    .map(creation => ({ creation, agent })));
  const identity = { owner: run.deviceId, runId: run.id, updatedAt: run.updated };
  const active = run.attempts.flatMap(attempt => {
    if (attempt.endedAt || !NATIVE_UNSETTLED.includes(attempt.status)) return [];
    const observation = { boundAt: attempt.startedAt || attempt.submittedAt || attempt.created,
      nativeObservedAt: attempt.nativeObservedAt, nativeTurnId: attempt.native?.turnId,
      nativeMessageId: attempt.native?.messageId, occupies: attempt.status !== 'unknown' || attempt.error === 'stop_unknown' };
    const binding = run.bindings.find(row => row.id === attempt.bindingId);
    if (attempt.kind === 'main') return (binding && !binding.remote && !binding.host || !binding && attempt.status === 'preparing' && !run.main.target)
      ? [{ ...identity, ...observation, pool: 'main', id: attempt.id, app: binding?.app || attempt.app, threadId: binding?.threadId,
        windowId: binding?.windowId || run.main.windowId, project: binding?.project.root || run.project.root,
        status: attempt.status, bindingId: binding?.id, reason: attempt.error }]
      : [];
    if (attempt.kind !== 'task') return [];
    const task = run.tasks.find(row => row.id === attempt.taskId);
    const work = run.works.find(row => row.id === attempt.workId);
    if (!task || task.executor === 'main' || task.isolation || !work || binding?.remote || work.project.host?.startsWith('ra-peer:')) return [];
    return [{ ...identity, ...observation, pool: 'fusion', id: attempt.id, app: attempt.app, threadId: binding?.threadId, windowId: binding?.windowId,
      project: work.project.root, taskId: task.id, status: attempt.status,
      reason: attempt.error || attempt.reason, bindingId: binding?.id }];
  });
  const byId = new Map(active.map(row => [row.id, row]));
  for (const { creation, agent } of pending) {
    const attempt = byId.get(creation.attemptId);
    if (attempt) {
      attempt.threadId ||= creation.nativeThreadId;
      attempt.creationId = creation.id;
      attempt.creationStatus = creation.status;
    } else byId.set(creation.id, { ...identity, pool: 'fusion', id: creation.id, app: creation.app, threadId: creation.nativeThreadId,
      windowId: creation.windowId, boundAt: creation.created || creation.startedAt,
      project: run.project.id === creation.projectId ? run.project.root
        : run.works.find(work => work.project.id === creation.projectId)?.project.root,
      projectId: creation.projectId, attemptId: creation.attemptId, workerId: agent.id,
      status: creation.status, reason: creation.error || creation.reason });
  }
  return [...byId.values()];
}
registerDispatchActivity('fusion', () => allFusionRuns().flatMap(localDispatchActivity), hint => {
  if (!hint?.occupancy) return;
  return Promise.allSettled([...dispatchObservers.values()].map(check => check()));
});

export function newFusionRun(deviceId, project, main, tier = 'balanced') {
  const now = Date.now();
  return { id: crypto.randomUUID(), computer: computerId(), deviceId, created: now, updated: now, revision: 0,
    title: 'Fusion 主工作台', favorite: false, removedAt: 0, project, main: { ...main, bindingId: '' }, tier, budget: null,
    status: 'ready', blockedReason: '', stopRequested: false, works: [], tasks: [], agents: [], assignments: [],
    attempts: [], bindings: [], events: [], commands: [], effects: [], questions: [], capabilities: [],
    observedMainMessages: [], observedMainTurns: [] };
}
export function fusionEvent(controller, type, data, id = crypto.randomUUID()) {
  const existing = controller.events.find(event => event.id === id);
  if (existing) return existing;
  const event = { id, type, data, at: Date.now(), deliveredTo: '' };
  controller.events.push(event);
  return event;
}
export function recordFusionEventDelivery(controller, ids, turnId, at = Date.now()) {
  if (!ids.length) return;
  const selected = new Set(ids);
  for (const event of controller.events) if (!event.deliveredTo && selected.has(event.id)) {
    event.deliveredTo = turnId;
    if (event.type === 'collaboration_message') event.receivedAt = at;
  }
}
export function fusionEffect(controller, kind, data, id = crypto.randomUUID()) {
  const existing = controller.effects.find(effect => effect.id === id);
  if (existing) return existing;
  const effect = { id, kind, data, status: 'pending', created: Date.now() };
  controller.effects.push(effect);
  return effect;
}
export function newFusionAttempt(controller, task, assignment, kind = 'task') {
  const attempt = { id: crypto.randomUUID(), taskId: task?.id || '', workId: task?.workId || '', assignmentId: assignment?.id || '',
    kind, app: assignment?.app || controller.main.app, model: assignment?.model ?? controller.main.model,
    ...((assignment || controller.main).explicitSettings && { explicitSettings: (assignment || controller.main).explicitSettings }),
    effort: assignment?.effort ?? controller.main.effort, created: Date.now(), status: 'queued', submission: 'not_submitted', bindingId: '',
    native: null, acceptedAt: null, endedAt: null, result: null, usage: null, baseline: null, changes: null };
  if (kind === 'main') attempt.workExecutions = [];
  if (task && ['read', 'write'].includes(task.access)) attempt.permissions = {
    access: task.access, scope: structuredClone(task.scope), peerGrants: structuredClone(task.peerGrants ?? []),
  };
  controller.attempts.push(attempt);
  if (task) { task.attemptIds.push(attempt.id); task.status = 'queued'; }
  return attempt;
}
export function fusionReviewBatch(attempt, attemptIds) {
  const batch = attempt.reviewBatch ||= { attemptIds: [], delivered: [] };
  for (const id of attemptIds) if (!batch.attemptIds.includes(id)) batch.attemptIds.push(id);
  return batch;
}
export function recordFusionReceipt(controller, native, value) {
  const binding = controller.bindings.find(row => row.id === controller.main.bindingId && row.threadId === native.threadId);
  if (!binding) return;
  const now = Date.now();
  const main = controller.attempts.find(row => row.kind === 'main' && row.native?.threadId === native.threadId && row.native.turnId === native.turnId);
  const ids = value.pendingReviews?.items.map(row => row.attemptId) || [];
  if (main && ids.length) {
    const batch = fusionReviewBatch(main, ids);
    for (const attemptId of ids) if (!batch.delivered.some(row => row.attemptId === attemptId))
      batch.delivered.push({ attemptId, requestId: native.requestId, at: now });
  }
}
export function fusionReviewKey(controller, items) {
  return crypto.createHash('sha256').update(JSON.stringify([items.map(row => [row.attemptId, row.waitingFor]),
    controller.events.findLast(row => row.type === 'user_input')?.id])).digest('hex');
}
// Older workbenches persisted the first provider's name for the same receipt.
export const fusionNativeReceipt = data => data.nativeReceipt ?? data.codexReceipt;

export function fusionAttemptWorkIds(controller, attempt) {
  if (attempt.kind !== 'main') return attempt.workId ? [attempt.workId] : [];
  return [...new Set([attempt.workId, ...(attempt.workExecutions || []).map(row => row.workId),
    ...controller.commands.filter(row => row.native.turnId === attempt.native?.turnId)
      .map(row => row.result.workId || controller.tasks.find(task => task.id === row.result.taskId)?.workId),
    ...controller.events.filter(row => attempt.eventIds?.includes(row.id)).map(row => row.data.workId),
  ].filter(Boolean))];
}
// A later attempt supersedes a refusal only for the work it actually covers.
export function fusionUnsentMainFailure(run, workId) {
  const attempt = run.attempts.findLast(row => row.kind === 'main'
    && fusionAttemptWorkIds(run, row).includes(workId));
  if (attempt?.status === 'failed' && attempt.endedAt && attempt.submission === 'not_submitted'
      && !attempt.acceptedAt && !attempt.native?.turnId && !attempt.native?.messageId && attempt.error) return attempt;
}
export function fusionSummary(controller) {
  // The overview response is available to paired clients. Never publish the
  // internal main owner (it contains native creations and MCP bearer grants).
  const { app, model, effort, bindingId, windowId, preparing, error, target } = controller.main;
  const main = { app, model, effort, bindingId, windowId, preparing, error, target };
  return { id: controller.id, computer: controller.computer, title: controller.title, favorite: controller.favorite === true,
    removedAt: controller.removedAt || 0, status: controller.status,
    ...(controller.removal ? { removal: controller.removal } : {}),
    project: controller.project, main, tier: controller.tier, updated: controller.updated,
    blockedReason: controller.blockedReason,
    works: { done: controller.works.filter(work => work.status === 'completed').length, total: controller.works.length },
    tasks: { done: controller.tasks.filter(task => task.status === 'accepted').length,
      total: controller.tasks.length, running: controller.tasks.filter(task => task.status === 'running').length } };
}
export function fusionBindingInUse(app, threadId, windowId) {
  const address = { app, threadId, windowId };
  return allFusionRuns().some(controller => controller.bindings.some(binding => binding.role !== 'main'
    && sameNativeConversation(binding, address)
    && controller.attempts.some(attempt => attempt.bindingId === binding.id && NATIVE_UNSETTLED.includes(attempt.status))));
}
export function fusionSessionReserved(value) {
  const { app } = value, key = nativeConversationKey(value);
  if (!key) return false;
  assertFusionReady();
  if ([...fusionState.failures.values()].some(failure => failure.stage === 'load')) throw Error('task_occupancy_unavailable');
  return allFusionRuns().some(run => run.bindings.some(binding =>
    !binding.host && nativeConversationKey(binding) === key)
    || [run.main, ...run.agents].some(owner => owner.creations?.some(creation =>
      creation.app === app && !['bound', 'rejected'].includes(creation.status)
      && [creation.nativeThreadId, creation.requestedThreadId]
        .some(threadId => nativeConversationKey({ app, threadId, windowId: creation.windowId }) === key))));
}
export function fusionProject(root, host = '', platform) {
  if (/^ra-hub:[a-f0-9]{16}$/.test(host)) {
    const windows = platform === 'win32' || platform === 'windows' ||
      platform === undefined && /^[a-z]:[\\/]/i.test(root);
    if (windows) {
      root = windowsProjectPath(root);
      if (!root) return null;
      return { id: JSON.stringify([host, normPath(root)]), root, host, platform: 'win32', name: path.win32.basename(root) || root };
    }
    if (!path.posix.isAbsolute(root ?? '') || root.startsWith('//')) return null;
    return { id: JSON.stringify([host, root]), root, host, ...(platform && { platform }), name: path.posix.basename(root) || root };
  }
  root = host ? root : localFilePath(root);
  if (!root || !(host ? path.posix : path).isAbsolute(root)) return null;
  root = host ? path.posix.normalize(root) : fs.existsSync(root) ? fs.realpathSync(root) : path.normalize(root);
  root = host ? normPath(root) : localFilePath(root);
  return { id: JSON.stringify([host, pathKey(root, !host)]), root, host, name: path.posix.basename(root) || root };
}
