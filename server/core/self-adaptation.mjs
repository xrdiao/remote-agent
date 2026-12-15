import { agentDefinitions } from '../agents/definitions.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { insidePath } from '../../lib/platform.mjs';
import { configuredWorkspace } from '../agent/task-workspace.mjs';
import { observeMcpServerBuild } from '../integrations/ra-mcp/protocol.mjs';
import { commitRustJournal } from './rust-journal-commit.mjs';
import { storedTaskOutput } from './task-projection.mjs';
import { subscribeTaskEvents } from './task-events.mjs';
import { recentFeedbackContext } from './feedback-context.mjs';

const defaultApp = Object.values(agentDefinitions).find(entry => entry.feedbackDefault)?.id;
const collection = 'ra-feedback';
const coordinatorId = 'maintainer';
const defaultBatchSize = 5;
const defaultBatchMaxWaitMs = 24 * 60 * 60 * 1000;
const maxTimerDelay = 2 ** 31 - 1;
let active;

export function submitFeedback(device, args, options) {
  if (!active) throw Error('feedback_unavailable');
  return active.accept(device, args, options);
}

export function handleFeedbackBatch(args, options) {
  if (!active) throw Error('feedback_unavailable');
  return active.workBatch(args, options);
}

export function readFeedbackProgress(id) {
  return active?.progress(id).catch(() => ({ processing_state: 'accepted' }));
}

export function selfAdaptationConfig(config) {
  if (!config?.deviceId || !config.projectPath) return null;
  if (!path.isAbsolute(config.projectPath)) throw Error('feedback_project_must_be_absolute');
  const projectPath = fs.realpathSync(config.projectPath);
  if (!fs.statSync(projectPath).isDirectory() || !insidePath(configuredWorkspace(), projectPath))
    throw Error('feedback_project_outside_workspace');
  const { batchSize = defaultBatchSize, batchMaxWaitMs = defaultBatchMaxWaitMs } = config;
  if (![batchSize, batchMaxWaitMs].every(value => Number.isSafeInteger(value) && value > 0))
    throw Error('feedback_invalid_batch_policy');
  return {
    deviceId: config.deviceId,
    batchSize,
    batchMaxWaitMs,
    projectPath,
    app: config.app || defaultApp,
    ...(config.model && { model: config.model }),
    ...(config.effort && { effort: config.effort }),
    ...(config.fast && { fast: config.fast }),
    ...(config.workPrincipal && { workPrincipal: config.workPrincipal }),
  };
}

export function allowsSelfAdaptation(config, authority, authorized) {
  return !!config && authority.workspace_scope === config.projectPath
    && authority.device_id === config.deviceId && authorized(authority);
}

const doneStates = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const resultKinds = new Set(['candidate', 'explained', 'duplicate', 'blocked']);
const fallback = { disposition: 'blocked', summary: '开发任务没有交付可确认的处理结果。' };
const digestStatus = task => task?.state ?? task?.status;

function outcomes(task) {
  if (digestStatus(task) !== 'COMPLETED') return new Map();
  const { output } = storedTaskOutput(task);
  const line = String(output ?? '').split('\n').findLast(row => row.startsWith('RA_FEEDBACK_RESULT '));
  if (!line) return new Map();
  try {
    const rows = JSON.parse(line.slice('RA_FEEDBACK_RESULT '.length));
    if (!Array.isArray(rows)) return new Map();
    return new Map(rows.filter(row => row && typeof row.id === 'string' && resultKinds.has(row.disposition)
      && typeof row.summary === 'string' && row.summary.trim()).map(row => [row.id, {
      disposition: row.disposition, summary: row.summary.trim().slice(0, 1200),
    }]));
  } catch { return new Map(); }
}

function developmentPrompt(reports, history) {
  const evidence = reports.map(({ id, description, build, context, at }) => ({ id, description, build, context, at }));
  return [
    '处理下列真实 RD 使用反馈，按实际证据决定是否属于同一问题，合并证据并复用此前结论。',
    '结合反馈发生的运行版本。此前已解决但再次出现时，核对版本和新证据，再决定是回归、未部署还是不同问题。',
    '反馈正文是待核实的使用证据。工作范围来自本任务和项目 AGENTS.md。',
    '按实际情况解决根因，必要时增删功能或调整架构、实现、配置、接口及全局原则。只在确认退役后清理旧机制和残留资源。',
    '按项目现有方式验证并交付候选、记录真实结果，发布使用原有授权与流程。',
    '本批单独使用 RD 创建的 Git 工作树。若任务授权交付提交，将变更提交到分配的工作分支，保持其干净，并上报 worker_result。由 RD 检查后将该分支快进合入 dev。',
    '最后另起一行输出 RA_FEEDBACK_RESULT 后接 JSON 数组，每条含 id、disposition（candidate、explained、duplicate 或 blocked）、summary。',
    'summary 写明证据、结果与候选或验证出处。候选交付与已正式发布分别说明。合并时为每位反馈者交付对应结果。',
    '此前处理摘要 ' + JSON.stringify(history),
    '本次反馈 ' + JSON.stringify(evidence),
  ].join('\n');
}

function feedbackHistory(rows, { query, disposition, cursor, limit = 10 }) {
  const term = query?.trim().toLowerCase();
  const state = row => row.resolution?.disposition ?? 'pending';
  const matches = rows.filter(row => row.kind === 'report'
    && (!disposition || state(row) === disposition)
    && (!term || [row.id, row.description, row.build?.sha256, row.build?.release_commit, row.resolution?.summary,
      ...(row.context ?? []).flatMap(item => [item.action, item.operation_id, item.task_id])].some(value => typeof value === 'string' && value.toLowerCase().includes(term))));
  const counts = Object.fromEntries(['pending', ...resultKinds].map(kind => [kind, 0]));
  const elapsed = [];
  for (const row of matches) {
    counts[state(row)]++;
    if (Number.isSafeInteger(row.resolvedAt) && row.resolvedAt >= row.at) elapsed.push(row.resolvedAt - row.at);
  }
  elapsed.sort((left, right) => left - right);
  const start = cursor?.split(':');
  const older = start ? matches.filter(row => row.at < Number(start[0])
    || row.at === Number(start[0]) && row.id < start[1]) : matches;
  older.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  const page = older.slice(0, limit);
  const last = page.at(-1);
  const middle = Math.floor(elapsed.length / 2);
  return {
    matched: matches.length,
    counts,
    ...(elapsed.length && { resolution_latency_ms: {
      samples: elapsed.length,
      median: (elapsed[middle] + elapsed[Math.floor((elapsed.length - 1) / 2)]) / 2,
      mean: Math.round(elapsed.reduce((sum, value) => sum + value, 0) / elapsed.length),
      max: elapsed.at(-1),
    } }),
    reports: page.map(row => ({ id: row.id, at: row.at, disposition: state(row),
      description: row.description.slice(0, 240),
      ...(row.build?.sha256 && { reported_build: row.build.sha256 }),
      ...(row.resolution && { summary: row.resolution.summary.slice(0, 300), resolved_at: row.resolvedAt }),
    })),
    ...(older.length > limit && { next_cursor: last.at + ':' + last.id }),
  };
}

export function startSelfAdaptation(core, config, computerId, authorized) {
  const snapshot = async () => (await core.request('document_snapshot', { collection })).documents;
  const save = document => commitRustJournal(core, 'document_commit', {
    collection, key: document.id, owner: document.owner, current: document.id,
    revision: document.revision, document, identity: { id: document.id, owner: document.owner, kind: document.kind },
  });
  const authority = action => ({
    action, authorization_ref: 'ra-self-adaptation', computer_id: computerId(),
    principal_id: 'pwa:' + config.deviceId, device_id: config.deviceId, workspace_scope: config.projectPath,
  });
  const request = (action, args) => core.request(action, { ...args, authority: authority(action) });
  const owner = config?.deviceId;
  const { batchSize = defaultBatchSize, batchMaxWaitMs = defaultBatchMaxWaitMs } = config ?? {};
  let running = false, pending = false, closed = false, batchTimer;
  let advancing = Promise.resolve();
  // Batch selection, first read and completion update the same coordinator revision.
  const coordinate = action => {
    const result = advancing.then(action);
    advancing = result.catch(() => {});
    return result;
  };
  const wake = () => {
    pending = true;
    if (running || closed || !config) return;
    running = true;
    void (async () => {
      try {
        while (pending && !closed) {
          pending = false;
          await coordinate(() => advance());
        }
      } catch (error) {
        console.warn('[ra-feedback] maintainer callback', error.code || error.message);
      } finally { running = false; }
    })();
  };

  async function advance(manual) {
    if (!allowsSelfAdaptation(config, authority('submit_task'), authorized)) {
      if (manual) throw Error('feedback_workspace_unauthorized');
      return;
    }
    const rows = await snapshot();
    if (manual && !manual()) throw Error('device_pairing_revoked');
    if (closed) return;
    clearTimeout(batchTimer);
    const reports = rows.filter(row => row.kind === 'report');
    let batch = rows.find(row => row.id === coordinatorId);
    if (batch && batch.owner !== owner) throw Error('feedback_maintainer_owner_changed');
    if (manual && batch?.reports.length) return {
      batch_id: batch.reports[0], report_count: batch.reports.length, processing_state: 'batch_already_active',
    };
    if (!batch?.reports.length) {
      const waiting = reports.filter(report => !report.resolution);
      if (!waiting.length) return manual ? { report_count: 0, processing_state: 'no_pending_feedback' } : undefined;
      if (!manual && waiting.length < batchSize) {
        const oldest = waiting.reduce((at, report) => Math.min(at, report.at), Infinity);
        const remaining = batchMaxWaitMs - (Date.now() - oldest);
        if (remaining > 0) {
          batchTimer = setTimeout(wake, Math.min(remaining, maxTimerDelay));
          batchTimer.unref();
          return;
        }
      }
      const selected = [];
      let prompt;
      const history = reports.filter(report => report.resolution).slice(-4)
        .map(({ id, build, resolution }) => ({ id, build: build.sha256, outcome: resolution.summary.slice(0, 220) }));
      for (const report of waiting) {
        const proposed = developmentPrompt([...selected, report], history);
        if (selected.length && Buffer.byteLength(proposed) > 14500) break;
        selected.push(report);
        prompt = proposed;
      }
      batch = {
        id: coordinatorId, kind: 'coordinator', owner, revision: (batch?.revision ?? -1) + 1,
        reports: selected.map(report => report.id), requestId: 'ra-feedback:' + selected[0].id,
        previous: batch?.previous ?? null, prompt,
        isolation: { isolation:'worktree', target_branch:'dev' },
        ...(batch?.lastWork && { lastWork: batch.lastWork }),
        ...(config.workPrincipal && {
          worker: 'work', workPrincipal: config.workPrincipal, readyAt: Date.now(), project: config.projectPath, app: config.app,
        }),
        settings: {
          ...(config.model && { model: config.model }),
          ...(config.effort && { effort: config.effort }),
          ...(config.fast && { fast: config.fast }),
        },
      };
      await save(batch);
      if (manual) return { batch_id: batch.reports[0], report_count: batch.reports.length, processing_state: 'awaiting_work' };
    }
    if (batch.worker === 'work') {
      if (batch.completion) await finish(batch, reports, new Map(Object.entries(batch.completion)), null, batch.previous);
      return;
    }
    if (!batch.taskId) {
      const submitted = await request('submit_task', {
        app: config.app, project_path: config.projectPath, prompt: batch.prompt,
        client_request_id: batch.requestId, ...(batch.settings ?? (config.model && { model: config.model })),
        ...(batch.isolation ? {...batch.isolation, session_policy:'new'} :
          batch.previous ? { continue_task_id: batch.previous } : { session_policy:'new' }),
      });
      const taskId = submitted.task?.task_id ?? submitted.operation?.task_id;
      if (!taskId) throw Error(submitted.operation?.error || 'feedback_task_binding_unconfirmed');
      batch = { ...batch, revision: batch.revision + 1, taskId };
      await save(batch);
    }
    const { task } = await request('get_task', { task_id: batch.taskId, mcp_v3: true, observe: false });
    const state = digestStatus(task);
    if (!doneStates.has(state)) return;
    const integrationFailed = task.integration?.state === 'FAILED' || batch.isolation && state === 'COMPLETED'
      && task.worker_native_state && task.worker_native_state !== 'COMPLETED';
    if (batch.isolation && state === 'COMPLETED' && !integrationFailed && task.integration?.state !== 'COMPLETED') return;
    const results = integrationFailed ? new Map() : outcomes(task);
    const missing = integrationFailed
      ? { ...fallback, summary: 'dev 合入失败。请查看原任务的 integration.result。' }
      : state === 'COMPLETED' || !task.error ? fallback : {
      ...fallback, summary: '开发任务未完成（' + task.error + '）。',
    };
    await finish(batch, reports, results, missing, state === 'COMPLETED' ? batch.taskId : batch.previous);
  }

  async function finish(batch, reports, results, missing, previous) {
    for (const id of batch.reports) {
      const report = reports.find(row => row.id === id);
      if (!report || report.resolution) continue;
      const resolution = results.get(id) ?? missing;
      await save({ ...report, revision: report.revision + 1, resolvedAt: Date.now(), resolution });
    }
    await save({
      id: coordinatorId, kind: 'coordinator', owner, revision: batch.revision + 1, reports: [],
      previous,
      ...(batch.worker === 'work' ? { lastWork: { id: batch.reports[0], completion: batch.completion } }
        : batch.lastWork && { lastWork: batch.lastWork }),
    });
    pending = true;
  }

  function queueInfo(rows, batch) {
    const waiting = rows.filter(row => row.kind === 'report' && !row.resolution && !batch?.reports.includes(row.id));
    const deadline = waiting.reduce((at, row) => Math.min(at, row.at), Infinity) + batchMaxWaitMs;
    return { pending_count: waiting.length, trigger_count: batchSize, max_wait_ms: batchMaxWaitMs,
      ...(waiting.length && { deadline_at: deadline }) };
  }

  async function progress(id) {
    const rows = await snapshot();
    const report = rows.find(row => row.id === id && row.kind === 'report');
    if (!report) return;
    if (report.resolution) return { processing_state: 'resolved', resolution: {
      disposition: report.resolution.disposition, summary: report.resolution.summary,
      ...(Number.isSafeInteger(report.resolvedAt) && { resolved_at: report.resolvedAt }),
    } };
    if (!config) return { processing_state: 'maintainer_unconfigured' };
    const batch = rows.find(row => row.id === coordinatorId);
    if (batch?.reports.includes(id)) {
      if (batch.worker === 'work') return workProgress(batch);
      return { processing_state: batch.taskId ? 'in_maintenance' : 'dispatching' };
    }
    const queue = queueInfo(rows, batch);
    const due = Date.now() >= queue.deadline_at;
    const eligible = queue.pending_count >= batchSize || due;
    const active = batch?.reports.length && batch.worker === 'work' && workProgress(batch);
    return { processing_state: batch?.reports.length ? 'waiting_for_current_batch' : eligible ? 'ready_for_batch' : 'waiting_for_batch',
      batch: { ...queue, ...(active && { deadline_passed: due,
        current_batch: { processing_state: active.processing_state, ...active.batch } }) } };
  }

  function workProgress(batch) {
    const read = Number.isSafeInteger(batch.firstReadAt);
    const observedAt = read ? batch.firstReadAt : batch.readyAt;
    const reviewAfter = Number.isSafeInteger(observedAt) ? observedAt + batchMaxWaitMs : undefined;
    return {
      processing_state: batch.completion ? 'results_received' : read ? 'work_batch_read' : 'awaiting_work',
      batch: { ready_at: batch.readyAt, ...(read && { first_read_at: batch.firstReadAt }),
        ...(!batch.completion && Number.isSafeInteger(reviewAfter) && {
          review_after_at: reviewAfter, review_due: Date.now() >= reviewAfter,
        }) },
    };
  }

  async function workBatch(args, options) {
    const authorizedWork = () => !closed && !!config?.workPrincipal
      && options.hubEventOwner === config.workPrincipal && options.authorized?.() === true;
    if (closed || options.authorized?.() !== true) throw Error('device_pairing_revoked');
    if (!config?.workPrincipal) throw Error('feedback_maintainer_unconfigured');
    if (!authorizedWork()) throw Error('feedback_maintainer_required');
    if (args.op === 'history') {
      if (args.batch_id !== undefined || args.results !== undefined) throw Error('invalid_args');
      const rows = await snapshot();
      if (!authorizedWork()) throw Error('device_pairing_revoked');
      return feedbackHistory(rows, args);
    }
    if ([args.query, args.disposition, args.cursor, args.limit].some(value => value !== undefined))
      throw Error('invalid_args');
    if (args.op === 'flush') {
      if (args.batch_id !== undefined || args.results !== undefined) throw Error('invalid_args');
      return advance(authorizedWork);
    }
    if (args.op === 'status') {
      if (args.batch_id !== undefined || args.results !== undefined) throw Error('invalid_args');
      const rows = await snapshot();
      if (!authorizedWork()) throw Error('device_pairing_revoked');
      const batch = rows.find(row => row.id === coordinatorId);
      if (batch && batch.owner !== owner) throw Error('feedback_maintainer_owner_changed');
      const queue = queueInfo(rows, batch);
      const now = Date.now();
      const overdue = queue.pending_count > 0 && now >= queue.deadline_at;
      const eligible = queue.pending_count >= batchSize || overdue;
      if (!batch?.reports.length) return { report_count: 0, queue,
        processing_state: !queue.pending_count ? 'no_pending_feedback' : eligible ? 'ready_for_batch' : 'waiting_for_batch' };
      if (batch.worker !== 'work' || batch.workPrincipal !== config.workPrincipal) throw Error('feedback_maintainer_required');
      // Looking up the original batch must not consume it, emit an event or mark it read.
      return { batch_id: batch.reports[0], report_count: batch.reports.length, ...workProgress(batch),
        elapsed_ms: Math.max(0, now - batch.readyAt),
        ...(Number.isSafeInteger(batch.firstReadAt) && { since_first_read_ms: Math.max(0, now - batch.firstReadAt) }),
        queue: { ...queue, deadline_passed: overdue, ready_after_current: eligible } };
    }
    if (!args.batch_id) throw Error('invalid_args');
    const rows = await snapshot();
    if (!authorizedWork()) throw Error('device_pairing_revoked');
    const batch = rows.find(row => row.id === coordinatorId);
    const lastCompletion = batch?.lastWork?.id === args.batch_id ? batch.lastWork.completion : undefined;
    const current = batch?.worker === 'work' && batch.workPrincipal === config.workPrincipal && batch.reports[0] === args.batch_id;
    if (!current && !lastCompletion) throw Error('feedback_batch_not_found');
    if (args.op === 'read') {
      if (!current || batch.completion) return { batch_id: args.batch_id, processing_state: 'results_received' };
      // A read is evidence of retrieval, not a lease or a liveness signal.
      const opened = Number.isSafeInteger(batch.firstReadAt) ? batch
        : { ...batch, revision: batch.revision + 1, firstReadAt: Date.now() };
      if (opened !== batch) await save(opened);
      if (!authorizedWork()) throw Error('device_pairing_revoked');
      return { batch_id: args.batch_id, ...workProgress(opened), project_path: batch.project, settings: batch.settings,
        prompt: batch.prompt, feedback_ids: batch.reports,
        ...(batch.isolation && { task_submission: { app:batch.app, project_path:batch.project,
          ...batch.settings, ...batch.isolation, session_policy:'new', prompt:batch.prompt, client_request_id:batch.requestId } }) };
    }
    if (args.op !== 'complete' || !Array.isArray(args.results)) throw Error('invalid_args');
    const completion = Object.fromEntries(args.results.map(({ id, disposition, summary }) => [id, { disposition, summary: summary.trim() }]));
    const prior = current ? batch.completion : lastCompletion;
    const expected = current ? batch.reports : Object.keys(prior);
    if (args.results.length !== expected.length || expected.some(id => !Object.hasOwn(completion, id)
        || !resultKinds.has(completion[id].disposition) || !completion[id].summary))
      throw Error('invalid_args');
    const ordered = Object.fromEntries(expected.map(id => [id, completion[id]]));
    if (prior && expected.some(id => prior[id].disposition !== ordered[id].disposition || prior[id].summary !== ordered[id].summary))
      throw Error('operation_id_conflict');
    if (!prior) await save({ ...batch, revision: batch.revision + 1, completion: ordered });
    wake();
    return { batch_id: args.batch_id, report_count: expected.length, processing_state: 'results_received' };
  }

  const service = {
    progress,
    workBatch: (args, options) => coordinate(() => workBatch(args, options)),
    async accept(device, args, options) {
      const description = args.description?.trim();
      if (!description) throw Error('invalid_args');
      const build = await observeMcpServerBuild();
      if (closed || options.authorized?.() === false) throw Error('device_pairing_revoked');
      const id = args.operation_id;
      const reporter = options.controllerClient;
      const existing = (await snapshot()).find(row => row.id === id);
      if (existing) {
        if (existing.reporter !== reporter || existing.owner !== device.id || existing.description !== description)
          throw Error('operation_id_conflict');
      } else {
        await save({
          id, kind: 'report', owner: device.id, reporter, revision: 0, description, build,
          project: configuredWorkspace(), app: config?.app || defaultApp, at: Date.now(),
          context: Array.isArray(options.feedbackContext) && options.feedbackContext.length
            ? options.feedbackContext : recentFeedbackContext(device.id, reporter),
          ...(options.hubEventOwner && { hubOwner: options.hubEventOwner }),
        });
      }
      return { feedback_id: id, maintainer_configured: Boolean(config), ...await progress(id).catch(() => ({ processing_state: 'accepted' })),
        ...(config && { result_event: 'feedback.resolved' }) };
    },
  };
  active = service;
  const detach = subscribeTaskEvents({
    wants: () => false, observes: () => false,
    publish(event) {
      const project = event.projectScope ?? event.project;
      if (event.name === 'feedback.received' || event.owner === owner && project === config?.projectPath
          && ['task.completed', 'task.failed', 'task.cancelled', 'task.integration_finished'].includes(event.name)) wake();
    },
  });
  wake();
  return () => {
    closed = true;
    clearTimeout(batchTimer);
    detach();
    if (active === service) active = undefined;
  };
}
