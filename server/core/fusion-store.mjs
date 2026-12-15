import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { commitRustJournal } from './rust-journal-commit.mjs';
import { workspaceAllowsSession } from '../agent/task-workspace.mjs';
import { DATA_DIR } from '../../lib/auth.mjs';
import { IS_WIN } from '../../lib/platform.mjs';
import { confirmedFusionClose } from '../fusion/provider-contract.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const records = value => Array.isArray(value) && value.every(object);
const string = value => typeof value === 'string';
const strings = value => Array.isArray(value) && value.every(string);
// Older v2 Fusion runs may already persist finite scalar question choices.
const questionOptions = value => Array.isArray(value) && value.every(option => string(option)
  || typeof option === 'boolean' || typeof option === 'number' && Number.isFinite(option));
const optional = (value, validate) => value == null || validate(value);
const project = value => object(value) && string(value.id) && string(value.root);
const sourceFile = path.join(DATA_DIR, 'fusion.json');
const ownerKey = id => 'fusion_owner:' + id;
const collections = ['works', 'tasks', 'agents', 'assignments', 'attempts', 'bindings', 'events', 'commands', 'effects', 'questions', 'capabilities'];

const criterion = row => object(row) && string(row.id) && string(row.text);
const criteria = value => Array.isArray(value) && value.every(criterion);
const creationOwner = row => optional(row.creations, records);
const plan = row => strings(row.scope) && criteria(row.criteria) && optional(row.mainScope, strings);
const delivery = row => optional(row.evidence, records) && optional(row.eventIds, strings);
const work = row => project(row.project) && records(row.plans) && row.plans.every(plan)
  && records(row.deliveries) && row.deliveries.every(delivery)
  && (row.candidate == null || object(row.candidate) && strings(row.candidate.eventIds) && delivery(row.candidate));
const task = row => records(row.inputs) && records(row.reviews) && row.reviews.every(review =>
  optional(review.evidence, records) && string(review.reason))
  && strings(row.attemptIds) && strings(row.dependsOn) && strings(row.assignmentIds)
  && strings(row.scope) && criteria(row.acceptance);
const snapshot = value => value == null || object(value) && (value.diff === undefined || string(value.diff))
  && (value.available ? records(value.files) : optional(value.files, records)) && optional(value.untracked, records);
const attempt = row => optional(row.beforeIds, strings) && optional(row.inputIds, strings) && optional(row.eventIds, strings) && optional(row.planDecisionIds, strings)
  && snapshot(row.baseline) && snapshot(row.changes) && optional(row.native, object)
  && (row.promptContext == null || object(row.promptContext)
    && (row.promptContext.version !== 1 || object(row.promptContext.fields)))
  && (row.result == null || object(row.result) && (row.result.text === undefined || string(row.result.text)) && optional(row.result.error, string))
  && (row.workExecutions == null || records(row.workExecutions) && row.workExecutions.every(entry =>
    (entry.scope === undefined || strings(entry.scope)) && snapshot(entry.baseline) && snapshot(entry.changes)))
  && (row.reviewBatch == null || object(row.reviewBatch) && strings(row.reviewBatch.attemptIds)
    && records(row.reviewBatch.delivered) && optional(row.reviewBatch.remaining, strings));
const capability = row => records(row.models) && row.models.every(model => string(model.model)
  && Array.isArray(model.efforts) && model.efforts.every(effort => string(effort) || object(effort) && string(effort.label)));
const effect = row => object(row.data) && optional(row.data.eventIds, strings)
  && (row.kind !== 'native-cleanup' || row.status !== 'done' || object(row.receipt)
    && string(row.data.bindingId) && string(row.data.threadId) && row.id === `native-cleanup:${row.data.bindingId}`
    && row.receipt.confirmed === true && (['delete', 'archive'].includes(row.receipt.action)
      || confirmedFusionClose(row.receipt)));

function validateRun(run, deviceId) {
  if (!object(run) || !run.id || !string(run.id) || run.deviceId !== deviceId || !string(deviceId) || !string(run.computer)
      || !Number.isSafeInteger(run.revision) || !project(run.project) || !object(run.main)
      || !string(run.main.app) || !string(run.main.bindingId) || !creationOwner(run.main)
      || !collections.every(key => records(run[key])) || !strings(run.observedMainMessages) || !strings(run.observedMainTurns)
      || !run.agents.every(creationOwner)
      || !run.bindings.every(row => string(row.id) && string(row.app) && string(row.windowId) && string(row.threadId)
        && project(row.project) && optional(row.workerReads, records))
      || run.main.bindingId && !run.bindings.some(row => row.id === run.main.bindingId && row.role === 'main' && row.app === run.main.app)
      || !run.works.every(work) || !run.tasks.every(task) || !run.attempts.every(attempt) || !run.capabilities.every(capability)
      || !run.questions.every(row => string(row.text) && questionOptions(row.options))
      || !run.events.every(row => object(row.data) && optional(row.data.text, string))
      || !run.commands.every(row => object(row.native) && string(row.native.turnId)
        && object(row.result) && optional(row.result.tasks, records))
      || !run.effects.every(effect)) {
    throw new Error('Fusion v2 工作台记录结构无效');
  }
}

const collection = 'workbench-v2';
const workbenchKey = (...identity) => createHash('sha256').update(JSON.stringify(identity)).digest('hex');

function observesNativeMainTurn(run, seat) {
  if (!run.main.bindingId || !run.bindings.some(binding => binding.id === run.main.bindingId &&
      binding.role === 'main' && binding.app === seat.app && binding.threadId === seat.threadId)) return false;
  return run.attempts.some(attempt => attempt.id === seat.id && attempt.kind === 'main' &&
    attempt.bindingId === run.main.bindingId && attempt.origin === 'user' && attempt.submission === 'accepted' &&
    Number.isSafeInteger(attempt.acceptedAt) && attempt.acceptedAt > 0 && attempt.native?.threadId === seat.threadId &&
    typeof attempt.native.turnId === 'string' && attempt.native.turnId.length > 0 &&
    typeof attempt.native.messageId === 'string' && attempt.native.messageId.length > 0);
}

export async function loadRustFusionSnapshot(runtime) {
  const { pointers, documents, issues } = await runtime.request('document_snapshot', { collection });
  const owners = Object.create(null);
  for (const [device, current] of Object.entries(pointers)) owners[device] = { current, runs: [] };
  for (const run of documents) (owners[run.deviceId] ||= { current: '', runs: [] }).runs.push(run);
  return { owners, issues };
}

export async function commitRustFusionRun(runtime, run, current, seats) {
  const owner = run.deviceId;
  const sessions = run.bindings.map(binding => ({
    id: workbenchKey(owner, run.id, binding.id),
    record: { source: 'fusion', run_id: run.id, device: owner, binding },
  }));
  const args = {
    collection, key: workbenchKey(owner, run.id), owner, current, revision: run.revision,
    legacy_id: run.id, identity: { id: run.id, deviceId: owner, computer: run.computer }, document: run, sessions,
    ...(seats !== undefined && { activity: seats.map(seat => ({
      ...seat, observed_native_receipt: observesNativeMainTurn(run, seat),
    })) }),
  };
  try { return await commitRustJournal(runtime, 'document_commit', args); }
  catch (error) {
    if (error.code === 'document_revision_conflict') {
      throw Object.assign(Error('fusion_revision_conflict'), { code: 'fusion_revision_conflict' });
    }
    throw error;
  }
}

let rust;
export async function installRustFusionJournal(runtime) {
  const snapshot = await loadRustFusionSnapshot(runtime);
  const journal = { runtime, snapshot, tail: Promise.resolve() };
  rust = journal;
  return () => { if (rust === journal) rust = undefined; };
}

export async function fusionMail(run, actor, input) {
  const journal = rust;
  if (!journal) throw Error('kernel_unavailable');
  await journal.tail;
  return journal.runtime.request('fusion_mail', {
    run_id: run.id, device_id: run.deviceId, work_id: actor.workId, dispatch_id: actor.attemptId,
    thread_id: actor.threadId, turn_id: actor.turnId, input,
  });
}

export function localFusionCoreCommands(run, project, authorize) {
  return async (target, action, params, signal) => {
    const runtime = rust?.runtime;
    const owner = run.externalAuthority;
    if (!runtime) throw Error('kernel_unavailable');
    if (!run.projectScoped || !owner || owner.device_id !== run.deviceId || run.project.id !== project.id
        || project.host || owner.computer_id !== target || !workspaceAllowsSession({ workspace: project.root })
        || await authorize?.(owner, 'fusion_submit', true) !== true)
      throw Object.assign(Error('durable_dispatch_not_authorized'), { retry: 'none' });
    signal?.throwIfAborted();
    const authority = { ...owner, action, workspace_scope: owner.workspace_scope ?? project.root };
    const request = (method, args) => runtime.request(method, {
      ...args, authority: { ...authority, action: method },
    });
    const { detail, wait_ms, if_version, ...input } = params;
    if (action === 'get_task' || action === 'read_task_output') {
      const { task } = await request('get_task', { task_id: input.task_id, observe: action === 'get_task', mcp_v3: true });
      return action === 'get_task' ? task : { task_id: task.task_id, output: task.output ?? '' };
    }
    if (action === 'submit_task' && (input.project_path !== project.root || input.exact_project !== true
        || input.session_policy !== 'new' || !['worktree', 'clone'].includes(input.isolation)
        || input.native_scope || input.continue_task_id)) throw Error('invalid_task_isolation_scope');
    if (!['submit_task', 'operation_status', 'cancel_task', 'approve_task'].includes(action))
      throw Error('unsupported_tool_action');
    if (action === 'approve_task') {
      input.native_request_id = input.request_id;
      if (input.answers_json !== undefined) input.answers = JSON.parse(input.answers_json);
    }
    try {
      const { operation, current_task } = await request(action, { ...input, mcp_v3: action === 'operation_status' });
      return { operation: operation.name ?? action, operation_id: operation.id ?? operation.operation_id,
        state: operation.legacy?.state ?? operation.state, task_id: operation.task_id,
        error: operation.error, result: operation.result, current_task };
    } catch (error) {
      if (action !== 'operation_status' && error.retry === 'none')
        return { error: error.code, preflight_rejected: true };
      throw error;
    }
  };
}

export function fusionWorkerKernel(run, attempt, mode, params) {
  return rust?.runtime.request('fusion_worker_result_internal', {
    ...params, mode, run_id: run.id, device_id: run.deviceId, task_id: attempt.taskId, dispatch_id: attempt.id,
  });
}

export async function observeFusionHealth(run, dispatch_id, native, turn, state) {
  const journal = rust;
  if (!journal) return;
  await journal.tail;
  const pending = state?.question || state?.approval;
  return journal.runtime.request('fusion_health_sample', {
    run_id: run.id, device_id: run.deviceId, dispatch_id, native,
    state: state?.waiting || pending ? 'WAITING' : 'RUNNING',
    output: String(turn.text || state?.waitingText || '').slice(-4096),
    ...(pending && { pending: { id: pending.id, kind: state.question ? 'question' : 'permission' } }),
  });
}

// Project the Core's current decision. A wait is never persisted in the Node scheduler.
export async function workGatePending(workId) {
  if (!rust || !workId) return false;
  await rust.tail;
  return rust.runtime.request('work_gate_pending', { work_id: workId });
}

export class FusionStore {
  constructor(file = sourceFile) {
    this.file = file;
    this.directory = file + '.runs';
    this.sequence = 0;
    this.unreadable = new Set();
  }
  runFile(deviceId, id) {
    const key = createHash('sha256').update(JSON.stringify([deviceId, id])).digest('hex');
    return path.join(this.directory, key + '.json');
  }
  load(report = () => {}) {
    if (this.file === sourceFile && rust) {
      const { owners, issues } = rust.snapshot;
      for (const [device, owner] of Object.entries(owners)) for (const run of owner.runs) validateRun(run, device);
      for (const { id, detail } of issues) report(this.file, new Error(detail), { runId: id });
      return owners;
    }
    return this.loadLegacy(report);
  }

  loadLegacy(report) {
    const owners = Object.create(null);
    const owner = id => owners[id] ||= { current: '', runs: [] };
    let index;
    try {
      index = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (index?.version !== 2 || !object(index.owners)) throw new Error('Fusion 索引不是 v2 格式');
    } catch (error) {
      if (error.code !== 'ENOENT') report(this.file, error);
      index = null;
    }
    for (const [deviceId, value] of Object.entries(index?.owners || {})) {
      if (!object(value) || !Array.isArray(value.runs) || !string(value.current)) {
        report(this.file, new Error('Fusion v2 owner 结构无效'), { deviceId });
        continue;
      }
      owner(deviceId).current = value.current;
      for (const run of value.runs) {
        try { validateRun(run, deviceId); owner(deviceId).runs.push(run); }
        catch (error) { report(this.file, error, { deviceId, runId: run?.id }); }
      }
    }
    let entries = [];
    try { entries = fs.readdirSync(this.directory); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }

    const indexed = new Map(Object.values(owners).flatMap(value => value.runs)
      .map(run => [this.runFile(run.deviceId, run.id), run]));
    const latest = new Map();
    for (const entry of entries.filter(name => name.endsWith('.json'))) {
      const file = path.join(this.directory, entry), earlier = indexed.get(file);
      // A shard is authoritative even when it is unreadable. Never recover from an older index copy.
      if (earlier) owner(earlier.deviceId).runs = owner(earlier.deviceId).runs.filter(row => row.id !== earlier.id);
      let record;
      try {
        record = JSON.parse(fs.readFileSync(file, 'utf8'));
        const { sequence, current, run } = record;
        validateRun(run, run?.deviceId);
        if (file !== this.runFile(run.deviceId, run.id) || !Number.isSafeInteger(sequence) || sequence < 1 || !string(current))
          throw new Error('Fusion v2 分片身份或序号无效');
        const value = owner(run.deviceId);
        value.runs.push(run);
        if (sequence > (latest.get(run.deviceId) || 0)) {
          value.current = current;
          latest.set(run.deviceId, sequence);
        }
        this.sequence = Math.max(this.sequence, sequence);
      } catch (error) {
        this.unreadable.add(file);
        const run = earlier || record?.run;
        report(file, error, { deviceId: run?.deviceId, runId: run?.id });
      }
    }
    return owners;
  }
  write(run, current, activity) {
    if (this.file === sourceFile && rust) {
      validateRun(run, run.deviceId);
      const journal = rust;
      const seats = (activity?.() || []).map(({ id, app, threadId, pool, occupies }) => ({
        id, app, threadId, pool, occupies: occupies !== false,
      }));
      journal.tail = journal.tail.then(() => commitRustFusionRun(journal.runtime, run, current, seats));
      return journal.tail;
    }
    const file = this.runFile(run.deviceId, run.id);
    if (this.unreadable.has(file)) throw new Error('Fusion 分片无法读取，已保留原始文件');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = file + '.' + randomUUID() + '.pending';
    const sequence = this.sequence + 1;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ sequence, current, run }), { mode: 0o600, flag: 'wx', flush: true });
      try { fs.renameSync(temporary, file); }
      catch (error) {
        if (!IS_WIN || error.code !== 'EPERM') throw error;
        fs.renameSync(temporary, file);
      }
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }); } catch { /* retain the original write error */ }
      throw error;
    }
    this.sequence = sequence;
  }
}
