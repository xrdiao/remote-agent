import { matchesNativeTurn, sameNativeConversation } from '../session/identity.mjs';
import { localFusionCoreCommands, withSessionMutation, observeFusionHealth } from '../core/driver.mjs';
import { timing } from '../task-timing.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findBin, localFilePath } from '../../lib/platform.mjs';
import { fusionProject, commitFusion, flushFusion, fusionEvent, fusionEffect, recordFusionEventDelivery, stateOfFusionRun, NATIVE_UNSETTLED, observeFusionDispatch } from './state.mjs';
import { automaticSessionReason, rememberRoutingSettings, routingEffort, routingKey, routingSettingsIndex } from '../core/driver.mjs';
import { nativeDefaultApproval, newTaskApprovalMode } from '../agent/new-task-approval.mjs';
import { fusionStatusEvent, publishFusionTaskEvent } from './task-events.mjs';
import { assertNativeSessionUnclaimedByTask, reconcileNativeSessionTaskClaim } from '../core/driver.mjs';
import { nativeCostSnapshot } from './cost.mjs';
import { FUSION_TOOLS, FUSION_FAST_TOOLS, fusionControllerPrompt, fusionTaskInput, fusionWorkerProject, assertScopedFusionProject } from './control.mjs';
import { fusionProviders, UI_AGENT_REGISTRY } from '../agents/registry-access.mjs';
import { resolveAgentCapabilities } from '../agents/capabilities.mjs';
import { agentDefinitions } from '../agents/definitions.mjs';
import { chatForWire } from '../chat-images.mjs';
import { publishSessionCleanup } from '../../lib/session-library.mjs';
import { markFusionSubmitting, nativeStopId, nativeTerminalOf, recordNativeTerminal, runNativeEffect, runNativeStop } from './effects.mjs';
import { confirmedFusionClose, fusionRouteCapabilities } from './provider-contract.mjs';
import { acknowledgeCollaboration, collaborationInbox, workerCollaborationTools } from './collaboration.mjs';
import { fusionWorkerPeerTools } from './hub-worker-tools.mjs';
import { hubDigest } from '../hub/protocol.mjs';
import { executeHubWorker, hubWorkerCommands, hubWorkerEffect, hubWorkerTarget, verifyHubWorkerProject } from './hub-worker.mjs';

const executeFile = promisify(execFile);

export async function fusionWorkspaceSnapshot(project, scope = [], { sample = false } = {}) {
  if (project.host) return { available: false, reason: '远程工作区差异需由原生 Agent 提供证据', at: Date.now() };
  const git = findBin('git');
  const root = localFilePath(project.root);
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 5000, windowsHide: true };
  const paths = scope.length ? scope.map(value => localFilePath(value)) : ['.'];
  const scopedFiles = await Promise.all(scope.map(async name => {
    const file = path.resolve(root, localFilePath(name));
    try {
      const stat = await fs.stat(file);
      const bytes = stat.isFile() ? await fs.readFile(file) : null;
      const sha256 = bytes && crypto.createHash('sha256').update(bytes).digest('hex');
      let excerpt;
      if (sample && bytes?.length <= 2048 && !bytes.includes(0) && !/^(?:\.|.*\/[.])/.test(name)) {
        try { excerpt = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
        catch { /* Binary content has a digest only. */ }
      }
      return { path: name, exists: true, directory: stat.isDirectory(),
        ...(sha256 && { sha256 }), ...(excerpt !== undefined && { excerpt }) };
    } catch (error) { if (error.code === 'ENOENT') return { path: name, exists: false }; throw error; }
  }));
  try {
    const [status, diff, untracked] = await Promise.all([
      executeFile(git, ['status', '--porcelain=v1', '-z'], options),
      executeFile(git, ['diff', '--binary', 'HEAD', '--', ...paths], options),
      executeFile(git, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths], options),
    ]);
    const files = await Promise.all(untracked.stdout.split('\0').filter(Boolean).map(async name => ({ path: name,
      sha256: crypto.createHash('sha256').update(await fs.readFile(path.join(root, name))).digest('hex') })));
    return { available: true, at: Date.now(), source: '执行边界的 Git 工作区与指定文件快照', status: status.stdout, diff: diff.stdout, untracked: files, files: scopedFiles };
  } catch (error) { return { available: false, at: Date.now(), reason: error.message, files: scopedFiles }; }
}

export function fusionProviderFor(context, adapterRegistry, providers = fusionProviders) {
  const provider = providers.forContext(context);
  if (adapterRegistry && adapterRegistry !== UI_AGENT_REGISTRY
      && !adapterRegistry[provider.app]?.native?.[provider.kind])
    throw new Error('未登记 Fusion 原生传输');
  return provider;
}

export class FusionAgent {
  constructor({ adapterRegistry, providers = fusionProviders, providerFor = context => fusionProviderFor(context, adapterRegistry, providers),
    authorizeDispatch, getAgentPeer, controllerContext, onEvent = () => {}, receiptTimeout = timing('fusion_receipt'),
    receiptGrace = timing('fusion_receipt_grace'), evidenceTimeout = timing('fusion_usage') } = {}) {
    this.providers = providers;
    this.contextProviders = new WeakMap();
    this.providerFor = context => this.contextProviders.get(context) || providerFor(context);
    this.adapterRegistry = adapterRegistry;
    this.authorizeDispatch = authorizeDispatch;
    this.getAgentPeer = getAgentPeer;
    this.receiptTimeout = receiptTimeout;
    this.receiptGrace = receiptGrace;
    this.evidenceTimeout = evidenceTimeout;
    this.live = new Map();
    this.onEvent = onEvent;
    this.controllerContext = controllerContext;
    this.active = new Map();
  }
  commit(run, edit) { return commitFusion(run, edit); }
  async softwareCapabilities() {
    const providers = this.providers.list().filter(({ app }) => !this.adapterRegistry || this.adapterRegistry[app]?.discover);
    return Promise.all(providers.map(async provider => {
      const { app, name, controller, worker } = provider;
      const capabilities = fusionRouteCapabilities(provider);
      try {
        const connected = await provider.connected(this);
        return { app, name, ...capabilities, connected,
          effectiveCapabilities: resolveAgentCapabilities({ controller, worker }, { ready: connected }) };
      }
      catch (error) { return { app, name, ...capabilities, connected: false, reason: error.message }; }
    }));
  }
  async close(context) {
    if (context) this.contextProviders.delete(context);
  }
  async openBinding(_controller, binding, { routingOnly = false } = {}) {
    return this.openProviderBinding(this.providers.forBinding(binding), binding, { routingOnly });
  }
  async openProviderBinding(provider, binding, options) {
    const context = await provider.open(binding, options);
    const native = context?.native;
    if (context?.app !== binding.app || context.backend !== provider.windowId || context.page?.id !== provider.windowId
        || native?.app !== binding.app || native.threadId !== binding.threadId
        || fusionProject(native.cwd, native.host || '')?.id !== binding.project.id)
      throw new Error('原生会话身份或项目与 Fusion Binding 不一致');
    this.contextProviders.set(context, provider);
    return context;
  }
  async prepareProject(controller, preparedWindowId) {
    const { main, project } = controller;
    const provider = this.providers.forProject(main.app, project, 'main', main.windowId);
    if (preparedWindowId !== provider.windowId) await provider.prepareProject?.(project);
    if (main.windowId !== provider.windowId) this.commit(controller, next => { next.main.windowId = provider.windowId; });
    return { windowId: provider.windowId };
  }
  async capabilities(controller, app, { worker = false } = {}) {
    const provider = this.providers.forProject(app, controller.project, worker ? 'worker' : 'main');
    const models = await provider.models(controller.project.root);
    if (!models.length && provider.modelSource && !provider.nativeDefaultSettings) throw new Error(`未读取到 ${provider.name} 后台模型候选`);
    const snapshot = nativeCostSnapshot(app, models, null, { windowId: provider.windowId, host: '', read: 'native-model-catalog' });
    return provider.modelSource ? { ...snapshot, source: provider.modelSource } : snapshot;
  }
  async createBinding(controller, owner, app, project, role, spec, preferred = '', routing) {
    const ownerId = role === 'main' ? '' : owner.id;
    const currentOwner = run => role === 'main' ? run.main : run.agents.find(row => row.id === ownerId);
    let creation = currentOwner(controller).creations?.findLast(row => row.app === app && row.projectId === project.id && !['rejected', 'bound'].includes(row.status)
      && (!row.attemptId || row.attemptId === routing?.attemptId));
    const provider = this.providers.forProject(app, project, role, creation?.windowId || preferred);
    const backend = provider.windowId;
    const context = { app, backend, page: { id: backend }, native: { app, threadId: '', host: '' } };
    let actual;
    if (creation && !(creation.status === 'creating' && creation.nativeCreationPhase === 'preflight')) {
      if (!creation.nativeThreadId) throw Object.assign(new Error(`${app} 后台创建结果无法确认，不能重新创建会话`), { creationUnknown: true });
      const saved = await this.openProviderBinding(provider, { app, role, id: creation.id, threadId: creation.nativeThreadId, project });
      actual = saved.native;
      await this.close(saved);
    } else {
      if (!creation) {
        creation = { id: crypto.randomUUID(), app, projectId: project.id,
          windowId: context.page.id, status: 'creating', startedAt: Date.now(),
          nativeCreationPhase: 'preflight',
          ...(routing ? { attemptId: routing.attemptId, reason: routing.reason } : {}) };
        this.commit(controller, next => { (currentOwner(next).creations ||= []).push(creation); });
      }
      const persistCreation = (phase, fields) => this.commit(controller, next => {
        Object.assign(currentOwner(next).creations.find(row => row.id === creation.id),
          { nativeCreationPhase:phase, nativeCreationObservedAt:Date.now(), ...fields });
      });
      try {
        actual = await provider.create(this, { ...context, native: { ...context.native, host: project.host || '' } }, {
          ...spec, role, requestId: creation.id, root: project.root,
          beforeCreate: async () => {
            await routing?.beforeCreate?.();
            persistCreation('requested');
            await flushFusion(controller);
            await routing?.beforeCreate?.();
          },
          onCreated: (thread, cwd) => {
            if (thread && fusionProject(cwd)?.id === project.id)
              persistCreation('acknowledged', { nativeThreadId:thread });
          },
          ...(role === 'main' && provider.lateCreationReceipt ? {
            onLateCreated: (thread, cwd) => {
              if (thread && fusionProject(cwd)?.id === project.id)
                persistCreation('acknowledged', { nativeThreadId:thread });
            },
          } : {}),
        }, controller, creation);
        this.commit(controller, next => {
          currentOwner(next).creations.find(row => row.id === creation.id).nativeThreadId = actual.threadId;
        });
      } catch (error) {
        const beforeCreate = currentOwner(controller).creations.find(row => row.id === creation.id).nativeCreationPhase === 'preflight';
        if (!error.fusionStoreError) {
          if (beforeCreate) persistCreation('not_dispatched', { error:error.message, status:'rejected' });
          else this.commit(controller, next => {
            Object.assign(currentOwner(next).creations.find(row => row.id === creation.id), { error: error.message, status: 'unknown' });
          });
        }
        throw Object.assign(error, { creationUnknown: !beforeCreate });
      }
    }
    creation = currentOwner(controller).creations.find(row => row.id === creation.id);
    if (actual?.app !== app || !actual.threadId || fusionProject(actual.cwd, actual.host || '')?.id !== project.id) {
      throw Object.assign(new Error('新原生会话的实际项目不匹配，未提交任务'), { creationUnknown: true });
    }
    const binding = { id: crypto.randomUUID(), role, app, windowId: context.page.id, threadId: actual.threadId,
      host: actual.host || '', project, nativeProject: actual, created: Date.now(),
      ...(creation.mcp ? { mcp: creation.mcp } : {}) };
    this.commit(controller, next => {
      next.bindings.push(binding);
      const owner = currentOwner(next);
      owner.bindingId = binding.id;
      if (routing) Object.assign(next.attempts.find(row => row.id === routing.attemptId),
        { bindingId: binding.id, sessionRoute: 'created', reason: creation.reason || routing.reason });
      Object.assign(owner.creations.find(row => row.id === creation.id), { status: 'bound', bindingId: binding.id, windowId: binding.windowId });
    });
    return controller.bindings.find(row => row.id === binding.id);
  }
  async prepareMain(controller) {
    this.providers.forProject(controller.main.app, controller.project, 'main', controller.main.windowId);
    if (controller.main.bindingId) {
      const binding = controller.bindings.find(row => row.id === controller.main.bindingId);
      this.providers.forBinding(binding);
      return binding;
    }
    if (!controller.main.windowId) await this.prepareProject(controller);
    return this.createBinding(controller, controller.main, controller.main.app, controller.project, 'main',
      { title: controller.title, model: controller.main.model, effort: controller.main.effort,
        instructions: fusionControllerPrompt(controller), tools: controller.projectScoped ? FUSION_FAST_TOOLS : FUSION_TOOLS }, controller.main.windowId);
  }
  async workerBinding(controller, task, assignment, attemptId, reroute, beforeCreate) {
    const agent = controller.agents.find(row => row.id === assignment.agentId);
    const work = controller.works.find(row => row.id === task.workId);
    const project = fusionWorkerProject(work, task);
    const attempt = controller.attempts.find(row => row.id === attemptId);
    if (attempt.bindingId) return { binding: controller.bindings.find(row => row.id === attempt.bindingId) };
    if (attempt.permissionResumeBindingId && reroute) throw Error('fusion_permission_update_original_session_unavailable');
    const ownIds = new Set(attempt.permissionResumeBindingId ? [attempt.permissionResumeBindingId]
      : [agent.bindingId, ...(agent.creations || []).map(row => row.bindingId)]);
    const candidates = controller.bindings.filter(row => ownIds.has(row.id) && row.role === 'worker'
      && row.approval_initialization?.state !== 'blocked'
      && row.app === assignment.app && row.project.id === project.id);
    const index = routingSettingsIndex();
    const hint = row => {
      const saved = index[routingKey(row)];
      return saved?.model === assignment.model && saved.effort === routingEffort(row.app, assignment.effort);
    };
    const sameNative = id => controller.bindings.find(row => row.id === id);
    const inUse = binding => controller.attempts.some(row => {
      if (row.id === attemptId || !NATIVE_UNSETTLED.includes(row.status)) return false;
      const current = sameNative(row.bindingId);
      return !!current && sameNativeConversation(current, binding);
    });
    const target = hubWorkerTarget(project);
    const localCore = !project.host && Boolean(task.isolation);
    if (target || localCore) {
      const current = candidates.find(row => row.id === agent.bindingId);
      const scope = JSON.stringify(task.workerMode === 'core' ? ['core', task.access, task.scope] : [task.access, task.scope]);
      if (!task.isolation && !current?.remote?.isolation && current?.remote?.scope === scope && current.remote.taskId)
        return { binding: current };
      if (!localCore) verifyHubWorkerProject(project);
      const id = crypto.randomUUID();
      this.commit(controller, next => {
        next.bindings.push({ id, role: 'worker', app: assignment.app, windowId: localCore ? 'local-core' : project.host,
          threadId: '', host: project.host, project, remote: { target: localCore ? controller.externalAuthority.computer_id : target, scope,
            ...(localCore && { localCore: true }),
            ...(task.isolation && {isolation:task.isolation}) }, created: Date.now() });
        next.agents.find(row => row.id === agent.id).bindingId = id;
      });
      return { binding: controller.bindings.find(row => row.id === id) };
    }
    if (project.host?.startsWith('ra-peer:')) throw Error('legacy_peer_execution_retired');
    const pending = agent.creations?.findLast(row => row.app === assignment.app && row.projectId === project.id
      && !['bound', 'rejected'].includes(row.status) && (!row.attemptId || row.attemptId === attemptId));
    const reasons = new Set(reroute ? [reroute.reason] : []);
    const rank = row => Number(hint(row)) * 2 + Number(row.id === agent.bindingId);
    if (!pending) for (const binding of candidates.sort((a, b) => rank(b) - rank(a))) {
      if (reroute?.skipped.has(binding.id)) continue;
      if (inUse(binding)) { reasons.add('target_busy'); continue; }
      let context, keep = false;
      try {
        await reconcileNativeSessionTaskClaim(binding);
        assertNativeSessionUnclaimedByTask(binding);
        context = await this.openBinding(controller, binding, { routingOnly: true });
        const reason = await this.workerSessionReason(binding, context, assignment);
        if (reason !== 'exact_tuple_idle') { reasons.add(reason); continue; }
        assertNativeSessionUnclaimedByTask(binding);
        if (inUse(binding)) { reasons.add('target_busy'); continue; }
        this.commit(controller, next => {
          next.agents.find(row => row.id === agent.id).bindingId = binding.id;
          Object.assign(next.attempts.find(row => row.id === attemptId), { bindingId: binding.id, sessionRoute: 'reused', reason });
        });
        keep = true;
        return { binding, context };
      } catch (error) {
        if (error.fusionStoreError) throw error;
        reasons.add(error.message === 'native_session_claimed' ? 'target_busy' : 'tuple_unconfirmed');
      } finally { if (!keep) await this.close(context); }
    }
    if (attempt.permissionResumeBindingId) throw Error('fusion_permission_update_original_session_unavailable');
    const reason = pending?.reason || (reasons.has('target_busy') ? 'target_busy'
      : reasons.has('tuple_unconfirmed') ? 'tuple_unconfirmed' : 'tuple_mismatch');
    return { binding: await this.createBinding(controller, agent, assignment.app, project, 'worker', { title: `Fusion · ${task.goal}`,
      model: assignment.model, effort: assignment.effort },
      '',
      { attemptId, reason, beforeCreate }) };
  }
  async workerSessionReason(binding, context, assignment) {
    const provider = this.providerFor(context);
    const actual = await provider.info(this, context, 'routingSettings');
    const status = provider.routingStatus ? await provider.routingStatus(context, actual) : (await provider.status(this, context)).state;
    if (actual) this.rememberBindingSettings(binding, actual);
    return automaticSessionReason({ ...assignment, project: binding.project }, { ...binding, workspace: context.native.cwd,
      busy: status?.busy, waiting: status?.waiting, statusKnown: status?.statusKnown !== false && typeof status?.busy === 'boolean' }, actual);
  }
  rememberBindingSettings(binding, actual) {
    rememberRoutingSettings({ ...binding, workspace: binding.project.root }, actual);
  }
  async executeRemoteWorker(run, attemptId, task, work, binding, recovering, validateSubmit, runtime) {
    const { call, target } = this.workerCoreRoute(run, binding);
    const current = () => run.attempts.find(row => row.id === attemptId);
    if (!recovering) {
      validateSubmit();
      this.commit(run, next => {
        const attempt = next.attempts.find(row => row.id === attemptId);
        const target = next.tasks.find(row => row.id === task.id);
        attempt.inputIds = target.inputs.filter(row => !row.deliveredAt).map(row => row.id);
        const inbox = [];
        let input = fusionTaskInput(next, target, attempt);
        for (const message of collaborationInbox(next, target.workId, target.workerId)) {
          const expanded = fusionTaskInput(next, target, attempt, [...inbox, message]);
          if (Buffer.byteLength(expanded.prompt) > 16000) break;
          inbox.push(message);
          input = expanded;
        }
        attempt.workerCollaboration = 'next_turn_inbox';
        attempt.collaborationMessageIds = inbox.map(message => message.id);
        attempt.prompt = input.prompt;
        attempt.promptContext = input.context;
        attempt.baseline = { available: false, at: Date.now(), reason: '隔离或跨机工作区变更需通过执行 Core 核验' };
      });
    }
    runtime.remoteBinding = binding;
    return executeHubWorker({
      call, target, project: binding.project, attemptId, app: current().app,
      model: current().model, effort: current().effort, prompt: current().prompt || '',
      previousTaskId: binding.remote.taskId, expectedThreadId: binding.threadId, taskId: current().remoteTaskId,
      expectedNative: current().native,
      access: task.access, paths: task.scope, mode: binding.remote.localCore ? 'core' : task.workerMode, recovering, signal: runtime.abort.signal,
      isolation: task.isolation, base: task.base, targetBranch: task.target_branch,
      onReceipt: async receipt => {
        this.commit(run, next => {
          next.attempts.find(row => row.id === attemptId).operationReceipt = receipt;
        });
        await flushFusion(run);
      },
      onObservation: async observation => {
        if (observation.terminal) runtime.verifiedRemoteTaskId = undefined;
        this.commit(run, next => {
          const row = next.attempts.find(value => value.id === attemptId);
          row.remoteObservation = { ...observation, at: Date.now() };
          if (observation.terminal) {
            delete row.stopError;
            delete row.stopOutcomeUnknown;
            delete row.outcomeUnknown;
          }
        });
        await flushFusion(run);
      },
      onWaiting: (waiting, available = true) => {
        const previous = this.live.get(attemptId)?.remoteWaiting;
        if (waiting && previous?.id === waiting.id && previous.kind === waiting.kind) return;
        if (!waiting && !previous) return;
        if (waiting) this.live.set(attemptId, { remoteWaiting: waiting, state: { waiting: waiting.id } });
        else this.live.delete(attemptId);
        this.commit(run, next => {
          const row = next.attempts.find(row => row.id === attemptId);
          const currentTask = next.tasks.find(t => t.id === row.taskId);
          if (currentTask && available && !row.stopRequested && !currentTask.stopRequested) {
            currentTask.status = waiting ? 'awaiting_user' : 'running';
            const worker = next.agents.find(a => a.id === currentTask.workerId);
            if (worker) worker.status = currentTask.status;
          }
          if (waiting) fusionEvent(next, 'native_question', { workId: row.workId, taskId: row.taskId,
            attemptId, bindingId: binding.id, text: waiting.detail || '', nativeRequest: waiting },
            'remote-native:' + attemptId + ':' + waiting.id);
        });
        stateOfFusionRun(run).notify(run);
        this.onEvent();
      },
      onTaskId: async taskId => {
        this.commit(run, next => {
          next.attempts.find(row => row.id === attemptId).remoteTaskId = taskId;
        });
        await flushFusion(run);
      },
      onActive: async taskId => {
        runtime.verifiedRemoteTaskId = taskId;
        if ((current().stopRequested || run.stopRequested) && !run.effects.some(row => row.id === 'fusion-cancel:' + attemptId)) {
          try { await this.stop(attemptId); }
          catch (error) { stateOfFusionRun(run).report('stop', error, run); }
        }
      },
      onSubmitting: async () => {
        validateSubmit();
        this.commit(run, next => {
          const row = next.attempts.find(row => row.id === attemptId);
          markFusionSubmitting(row, { requestId: attemptId, bindingId: binding.id, threadId: binding.threadId },
            '远端提交已登记或结果未知，不能重复派工');
        });
        await flushFusion(run);
        validateSubmit();
      },
      onSubmitted: async (threadId, messageId, turnId) => {
        this.commit(run, next => {
          const row = next.attempts.find(row => row.id === attemptId);
          const nativeBinding = next.bindings.find(row => row.id === binding.id);
          nativeBinding.threadId = threadId;
          nativeBinding.remote.taskId = row.remoteTaskId;
          Object.assign(row, { status: row.stopRequested || row.status === 'stopping' ? 'stopping' : 'running',
            submission: 'accepted', acceptedAt: row.acceptedAt || Date.now(),
            native: { threadId, turnId, messageId } });
          const target = next.tasks.find(value => value.id === row.taskId);
          target.status = row.status;
          const worker = next.agents.find(value => value.id === target.workerId);
          if (worker) worker.status = row.status;
          acknowledgeCollaboration(next, target.workId, { id: target.workerId, turnId: turnId || messageId },
            row.collaborationMessageIds || [], 'native_submission');
          for (const input of target.inputs.filter(value => !value.deliveredAt && row.inputIds?.includes(value.id)))
            Object.assign(input, { deliveredAt: row.acceptedAt, attemptId, nativeTurnId: messageId });
          delete row.error; delete row.outcomeUnknown;
        });
        await flushFusion(run);
      },
    });
  }
  hubCommands(run) {
    return hubWorkerCommands(run, this.getAgentPeer?.(), this.authorizeDispatch);
  }
  workerCoreRoute(run, binding) {
    if (binding.remote?.localCore) return { call: localFusionCoreCommands(run, binding.project, this.authorizeDispatch),
      target: binding.remote.target };
    return { call: this.hubCommands(run), target: verifyHubWorkerProject(binding.project) };
  }
  async reconcileRemoteEffects(run, matches = () => true) {
    for (const entry of run.effects.filter(row => row.status === 'outcomeUnknown')) {
      if (!['native-input', 'native-stop'].includes(entry.kind)) continue;
      const attempt = run.attempts.find(row => row.id === entry.data.attemptId);
      if (!attempt || !matches(attempt)) continue;
      const binding = run.bindings.find(row => row.id === attempt?.bindingId);
      if (!binding?.remote) continue;
      const { call, target } = this.workerCoreRoute(run, binding);
      const stopping = entry.kind === 'native-stop';
      const action = stopping ? 'cancel_task' : 'approve_task';
      const client_request_id = stopping ? entry.id : 'fusion-approval:' + hubDigest(entry.id);
      const recover = () => hubWorkerEffect(call, target, action, { client_request_id }, true);
      try {
        await runNativeEffect(run, { id: entry.id, kind: entry.kind, data: entry.data,
          canSettle: () => !this.disposed, recover }, recover);
      } catch (error) {
        if (error.fusionStoreError) throw error;
      }
    }
  }
  async configure(context, attempt, controller) {
    const model = controller?.capabilities?.find(row => row.app === attempt.app)?.models.find(row => row.model === attempt.model);
    const provider = this.providerFor(context), current = await provider.info(this, context, 'settings');
    if (current.model !== attempt.model) await provider.action(this, context, 'model', attempt.model);
    if (attempt.effort && (current.effort !== attempt.effort || current.model !== attempt.model))
      await provider.action(this, context, 'effort', attempt.effort);
    const actual = await provider.info(this, context, 'settings');
    // v538: a native model of the same advertised family satisfies the assignment.
    if (actual.model !== attempt.model && (!model?.family || actual.family !== model.family)) throw new Error('原生未确认选中任务模型');
    if (attempt.effort && actual.effort !== attempt.effort) throw new Error('原生未确认任务思考强度');
    return actual;
  }
  async execute(run, attemptId, prompt, recovering, validateSubmit, reroute) {
    const current = () => run.attempts.find(row => row.id === attemptId);
    const update = edit => this.commit(run, next => edit(next.attempts.find(row => row.id === attemptId), next));
    if (current().nativeTerminal) return current().nativeTerminal;
    const abort = new AbortController();
    const runtime = { run, attemptId, abort };
    this.active.set(attemptId, runtime);
    const task = run.tasks.find(row => row.id === current().taskId);
    const work = task && run.works.find(row => row.id === task.workId);
    const stopping = () => run.stopRequested || current().stopRequested || current().status === 'stopping'
      || run.tasks.find(row => row.id === current().taskId)?.stopRequested;
    const checkCancelled = () => {
      abort.signal.throwIfAborted();
      if (!recovering && (stopping() || current().endedAt))
        throw Object.assign(new Error('未提交的任务已取消'), { cancelled: true });
    };
    const routingChanged = reason => Object.assign(Error(reason), { workerRoutingReason: reason });
    let redirect;
    try {
      await flushFusion(run);
      checkCancelled();
      const assignment = run.assignments.find(row => row.id === current().assignmentId);
      // Recovery opens the previously journaled binding, even if a later task changed the worker's binding.
      const selected = recovering ? { binding: run.bindings.find(row => row.id === current().bindingId) }
        : current().kind === 'main' ? { binding: run.bindings.find(row => row.id === run.main.bindingId) }
          : await this.workerBinding(run, task, assignment, attemptId, reroute, () => {
            checkCancelled();
            validateSubmit();
          });
      const { binding } = selected;
      if (selected.context) runtime.context = selected.context;
      if (!binding) throw new Error('原生执行缺少已登记的 Binding，结果待核对');
      if (binding.app !== current().app || assignment && assignment.app !== binding.app
          || binding.project.id !== (fusionWorkerProject(work, task) || run.project).id)
        throw new Error('Fusion attempt 与已登记原生 Binding 不一致');
      checkCancelled();
      if (current().bindingId !== binding.id) update(attempt => { attempt.bindingId = binding.id; });
      if (binding.remote)
        return await this.executeRemoteWorker(run, attemptId, task, work, binding, recovering, () => {
          checkCancelled();
          validateSubmit();
        }, runtime);
      if (!task && this.providers.forBinding(binding).controllerContextRequired && this.controllerContext) {
        const context = await this.controllerContext();
        if (!context || context.native.threadId !== binding.threadId || context.ref.deviceId !== 'fusion:' + binding.id)
          throw Error('fusion_controller_context_unavailable');
        runtime.context = context;
        runtime.borrowedContext = true;
      }
      const context = runtime.context ||= await this.openBinding(run, binding);
      const provider = this.providerFor(context);
      if (context.routingOnly) await provider.loadContext(context);
      Object.assign(runtime, { provider, binding, current, update, stopping });
      if (!recovering && task && (provider.workerTools || provider.peerTools)) {
        const collaboration = workerCollaborationTools({ run, binding, attemptId, authorize: this.authorizeDispatch,
          active: () => !abort.signal.aborted && !stopping() && !runtime.done, wake: () => this.onEvent() });
        collaboration.instructions += ` Task ID ${task.id}. Dispatch ID ${attemptId}.`;
        let peer;
        if (task.peerGrants) {
          validateSubmit();
          const transport = this.getAgentPeer?.();
          if (!transport) throw Error('fusion_peer_transport_unavailable');
          peer = fusionWorkerPeerTools({
            grants: task.peerGrants, access: task.access, transport, deviceId: run.deviceId,
            local: { id: task.id, root: work.project.root, scope: task.scope },
            clientId: run.externalAuthority?.principal_id,
            delegation:run.externalAuthority?.hub_grant,
            refreshAuthority: report => this.authorizeDispatch?.(run.externalAuthority,'fusion_submit',true,report),
            authorized: () => Boolean(run.externalAuthority) && !abort.signal.aborted && !stopping() && !runtime.done
              && this.authorizeDispatch?.(run.externalAuthority) === true,
            audit: entry => update(attempt => { attempt.peerCalls = [...(attempt.peerCalls || []).slice(-63), entry]; }),
          });
        }
        const bindTools = peer ? provider.peerTools : provider.workerTools || provider.peerTools;
        runtime.releasePeerTools = await bindTools.call(provider, context, run, attemptId, peer ? {
          tools: [...peer.tools, ...collaboration.tools], instructions: peer.instructions + '\n' + collaboration.instructions,
          invoke: (input, signal) => input.tool === collaboration.tools[0].name
            ? collaboration.invoke(input, signal) : peer.invoke(input, signal),
          permissions: current().permissions ?? { access: task.access, scope: task.scope, peerGrants: task.peerGrants ?? [] }, recordPermissions: actual => update(row => { row.nativePermissions = actual; }),
        } : { ...collaboration, serverName: 'ra-collaboration', permissions: current().permissions ?? { access: task.access, scope: task.scope, peerGrants: task.peerGrants ?? [] },
          recordPermissions: actual => update(row => { row.nativePermissions = actual; }) });
      }
      const execute = async () => {
        checkCancelled();
        if (!recovering) {
          const reused = task && current().sessionRoute === 'reused';
          const messageId = task && provider.prepareTask ? await provider.prepareTask(context, current(), task) : current().messageId;
          if (task && !reused && !provider.prepareTask)
            this.rememberBindingSettings(binding, await this.configure(context, current(), run));
          if (task && !reused && provider.prepareTask)
            this.rememberBindingSettings(binding, await provider.info(this, context, 'settings'));
          const before = await provider.readTurn(this, context);
          if (before.threadId !== binding.threadId) throw new Error('原生结果身份与 Binding 不一致');
          if (before.turnId && !before.ended) {
            if (reused) throw routingChanged('target_busy');
            throw new Error('原生会话仍有未结束的执行，提交尚未发生');
          }
          const baseline = task ? await this.workspaceEvidence(run, work.project, task.scope) : null;
          checkCancelled();
          validateSubmit();
          update((attempt, next) => {
            const task = next.tasks.find(row => row.id === attempt.taskId);
            if (task) {
              attempt.inputIds = task.inputs.filter(input => !input.deliveredAt).map(input => input.id);
              const inbox = collaborationInbox(next, task.workId, task.workerId);
              attempt.workerCollaboration = runtime.releasePeerTools ? 'live' : 'next_turn_inbox';
              attempt.collaborationMessageIds = inbox.map(row => row.id);
              const input = fusionTaskInput(next, task, attempt, inbox);
              prompt = input.prompt;
              attempt.promptContext = input.context;
            }
            Object.assign(attempt, { messageId, beforeIds: before.ids, beforeTurnId: before.turnId || '', prompt, baseline });
          });
        }
        const observing = this.observe(runtime, recovering);
        if (!recovering) {
          // A receipt can arrive before the transport returns. The observer owns the settlement.
          Promise.resolve().then(async () => {
            const ack = await withSessionMutation(binding, 'fusion', async () => {
              checkCancelled();
              if (task && current().sessionRoute === 'reused') {
                const reason = await this.workerSessionReason(binding, context, assignment);
                if (reason !== 'exact_tuple_idle') throw routingChanged(reason);
              }
              const input = { text: prompt, requestId: attemptId, messageId: current().messageId };
              if (task && current().sessionRoute === 'created') {
                const requested = newTaskApprovalMode(run.main.approvalMode);
                const record = approval => update((attempt, next) => {
                  attempt.approval_initialization = approval;
                  next.bindings.find(row => row.id === binding.id).approval_initialization = approval;
                });
                if (provider.initializeApproval) input.initializeApproval = async () => {
                  checkCancelled();
                  validateSubmit();
                  const approval = await provider.initializeApproval(binding, requested, context);
                  record(approval);
                  if (approval.state === 'blocked') throw Error('native_task_approval_initialization_blocked');
                };
                else record(nativeDefaultApproval(binding.threadId, requested));
              }
              const beforeWrite = await provider.readTurn(this, context);
              if (beforeWrite.threadId !== binding.threadId || beforeWrite.turnId && !beforeWrite.ended
                  || (beforeWrite.turnId || '') !== current().beforeTurnId) throw routingChanged('target_busy');
              return provider.submit(this, context, input, async () => {
                checkCancelled();
                if (runtime.done) throw new Error('原生观察已关闭，提交尚未发生');
                validateSubmit();
                update(attempt => {
                  markFusionSubmitting(attempt, { requestId: attemptId, threadId: binding.threadId, bindingId: binding.id,
                    messageId: attempt.messageId || '', beforeTurnId: attempt.beforeTurnId }, 'Fusion 提交已登记，结果待核对');
                });
                await flushFusion(run);
                checkCancelled();
                validateSubmit();
                runtime.armReceiptDeadline();
              }, runtime.changed);
            });
            if (runtime.done) return;
            if (ack?.turnId && ack.thread === binding.threadId && !current().native) update(attempt => {
              attempt.submitReceipt = { turnId: ack.turnId, messageId: ack.messageId };
            });
            runtime.changed();
          }).catch(error => {
            if (current()?.submission === 'not_submitted' || error.fusionStoreError) runtime.finish(null, error);
            else runtime.changed(error);
          });
        }
        return observing;
      };
      const terminal = await (provider.observe ? provider.observe(context, execute) : execute());
      // Supplemental evidence may fail after native completion. The terminal fact is already durable.
      const [settings, changes] = await Promise.all([
        run.projectScoped ? null : this.usageEvidence(run, () => provider.info(this, context, 'settings')),
        task ? this.workspaceEvidence(run, work.project, task.scope, {
          sample: run.projectScoped && task.access === 'read' && task.scope.length <= 4,
        }) : null,
      ]);
      return { ...terminal, changes, ...(settings && { usage: { native: settings.usage, observedAt: terminal.endedAt,
        basis: settings.usageBasis || '原生未提供可读取的会话用量', actualCost: 'unknown' } }) };
    } catch (error) {
      const attempt = current();
      if (recovering || attempt.permissionResumeBindingId || !error.workerRoutingReason || attempt.sessionRoute !== 'reused'
          || attempt.submission !== 'not_submitted' || attempt.submitIntent) throw error;
      checkCancelled();
      redirect = { skipped: new Set([...(reroute?.skipped || []), attempt.bindingId]), reason: error.workerRoutingReason };
      update(row => {
        row.bindingId = '';
        for (const key of ['sessionRoute', 'reason', 'messageId', 'beforeIds', 'beforeTurnId', 'promptContext', 'baseline']) delete row[key];
      });
    } finally {
      abort.abort();
      runtime.unsubscribe?.();
      if (this.active.get(attemptId) === runtime) this.active.delete(attemptId);
      if (this.live.delete(attemptId)) stateOfFusionRun(run).notify(run);
      try {
        await runtime.releasePeerTools?.();
        if (runtime.context && !runtime.borrowedContext) await this.close(runtime.context);
      }
      catch (error) { stateOfFusionRun(run).report('close', error, run); }
    }
    return this.execute(run, attemptId, prompt, recovering, validateSubmit, redirect);
  }
  async usageEvidence(run, read) {
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('原生用量读取超时')), this.evidenceTimeout);
        timer.unref();
      });
      return await Promise.race([deadline, Promise.resolve().then(read)]);
    } catch (error) {
      stateOfFusionRun(run).report('settings', error, run);
      return {};
    } finally { clearTimeout(timer); }
  }
  async workspaceEvidence(run, project, scope, options) {
    try {
      if (options?.sample) assertScopedFusionProject(project, scope);
      return await fusionWorkspaceSnapshot(project, scope, options);
    }
    catch (error) {
      stateOfFusionRun(run).report('workspace', error, run);
      return { available: false, at: Date.now(), reason: error.message };
    }
  }
  observe(runtime, recovering) {
    const { run, context, binding, attemptId, provider, current, update, abort } = runtime;
    return new Promise((resolve, reject) => {
      let reading = false, again = false, deadline, unregister;
      const finish = runtime.finish = (result, error) => {
        if (runtime.done) return;
        runtime.done = true;
        clearTimeout(deadline);
        runtime.unsubscribe?.();
        unregister?.();
        error ? reject(error) : resolve(result);
      };
      runtime.armReceiptDeadline = () => {
        if (deadline || runtime.done) return;
        deadline = setTimeout(() => {
          // A slow transport may already be reading the exact receipt. Keep
          // this observer and its identity for one bounded final read window.
          deadline = setTimeout(() => finish(null, runtime.lastError
            || new Error('尚未核对原生接受结果，不能自动重发')), this.receiptGrace).unref();
          void check(true);
        }, this.receiptTimeout).unref();
      };
      const check = async (polling = false) => {
        if (runtime.done || current().submission === 'not_submitted') return;
        if (reading) { again = true; return; }
        reading = true;
        try {
          const attempt = current();
          const turn = await provider.readTurn(this, context, {
            id: attempt.native?.messageId || attempt.submitReceipt?.messageId || attempt.messageId || '', attemptId,
            previous: attempt.beforeIds || [], generationId: attempt.native?.generationId || attempt.submitReceipt?.turnId || '',
          });
          if (runtime.done) return;
          if (turn.threadId !== binding.threadId) throw new Error('原生结果身份与 Binding 不一致');
          if (turn.id && attempt.native?.turnId && attempt.native.turnId !== turn.turnId)
            throw new Error('原生结果与已登记轮次不一致');
          if (agentDefinitions[context.app]?.task?.generationBound && turn.id && attempt.native?.messageId
              && (turn.id !== attempt.native.messageId || attempt.native.generationId && turn.generationId
                && turn.generationId !== attempt.native.generationId)) throw new Error('Cursor 原生消息或 generation 与已登记轮次不一致');
          if (turn.id && turn.accepted !== false || turn.ended && attempt.native?.turnId === turn.turnId) {
            const native = { threadId: binding.threadId, turnId: turn.turnId, messageId: turn.id || attempt.native?.messageId,
              generationId: turn.generationId || attempt.native?.generationId || '' };
            if (!native.turnId || !native.messageId) throw new Error('原生回执缺少轮次身份');
            if (turn.supersededBy) throw Error('native_observation_identity_mismatch');
            const terminal = turn.ended ? { native, ...nativeTerminalOf(turn) } : null;
            const now = Date.now();
            if (terminal || attempt.submission !== 'accepted' || attempt.status === 'unknown' || !attempt.native?.turnId
                || turn.current && (polling || !attempt.nativeObservedAt)) update((row, next) => {
              if (turn.current || terminal) row.nativeObservedAt = now;
              const stopUnknown = !terminal && row.stopOutcomeUnknown;
              Object.assign(row, { native, submission: 'accepted', acceptedAt: row.acceptedAt || Date.now(),
                status: stopUnknown ? 'unknown' : runtime.stopping() ? 'stopping' : 'running' });
              if (turn.settings?.nativeModel) row.nativeModel = turn.settings.nativeModel;
              if (!stopUnknown) { delete row.error; delete row.outcomeUnknown; }
              const task = next.tasks.find(value => value.id === row.taskId);
              for (const input of task?.inputs || []) if (!input.deliveredAt && row.inputIds?.includes(input.id))
                Object.assign(input, { deliveredAt: row.acceptedAt, attemptId, nativeTurnId: native.turnId });
              if (task) {
                task.status = row.status;
                acknowledgeCollaboration(next, task.workId, { id: task.workerId, turnId: native.turnId },
                  row.collaborationMessageIds || [], 'native_submission');
              }
              const worker = task && next.agents.find(value => value.id === task.workerId);
              if (worker) worker.status = row.status;
              if (next.projectScoped && row.kind === 'main')
                recordFusionEventDelivery(next, row.eventIds || [], native.turnId, row.acceptedAt);
              if (terminal) recordNativeTerminal(next, row, terminal);
            });
            clearTimeout(deadline); deadline = undefined;
            if (terminal) { finish(terminal); return; }
            if (!turn.current) throw new Error('原生已离开该轮次，结果待核对');
            if (runtime.stopping()) this.stop(attemptId).catch(error => {
              stateOfFusionRun(run).report('stop', error, run);
            });
            this.observeInteractions(runtime, native, turn.current);
            if (polling && attempt.kind === 'task' && !runtime.stopping()) {
              void Promise.resolve(runtime.interactionRead).then(() => {
                if (!runtime.done && !runtime.stopping())
                  return observeFusionHealth(run, attemptId, native, turn, this.live.get(attemptId)?.state);
              }).catch(error => stateOfFusionRun(run).report('health', error, run));
            }
          } else {
            const rejection = await provider.info(this, context, 'sendError', attemptId);
            if (runtime.done) return;
            if (rejection?.status === 'error' && rejection.outcome === 'rejected')
              throw Object.assign(new Error(rejection.message), { nativeRejected: true });
            if (rejection?.message) runtime.lastError = new Error(rejection.message);
            runtime.armReceiptDeadline();
          }
        } catch (error) {
          if (error?.code === 'CODEX_RPC_TIMEOUT' || error?.name === 'TimeoutError') {
            runtime.lastError = error;
            runtime.armReceiptDeadline();
          } else finish(null, error);
        }
        finally { reading = false; if (again && !runtime.done) { again = false; void check(); } }
      };
      runtime.changed = error => {
        if (error) runtime.lastError = error;
        void check();
      };
      unregister = observeFusionDispatch(attemptId, () => check(true));
      runtime.unsubscribe = provider.subscribe(context, error => error ? finish(null, error) : runtime.changed());
      abort.signal.addEventListener('abort', () => finish(null, abort.signal.reason), { once: true });
      if (recovering) { runtime.armReceiptDeadline(); runtime.changed(); }
    });
  }
  observeInteractions(runtime, native, current) {
    if (!current || !runtime.provider.status) return;
    if (runtime.interactionRead) { runtime.interactionAgain = true; return; }
    const { run, context, binding, attemptId, provider, update } = runtime;
    runtime.interactionRead = Promise.resolve().then(async () => {
      const snapshot = await provider.status(this, context, native);
      if (runtime.done || runtime.current().native?.turnId !== native.turnId) return;
      const { state, chat } = snapshot || {};
      const waiting = state?.waiting;
      const request = state?.question?.id || state?.approval?.id || waiting;
      const id = waiting && `native-question:${attemptId}:${request}`;
      const firstRequest = id && !run.events.some(event => event.id === id);
      const status = runtime.stopping() ? 'stopping' : waiting ? 'awaiting_user' : 'running';
      const task = run.tasks.find(row => row.id === runtime.current().taskId);
      if (task && task.status !== status || firstRequest) update((attempt, next) => {
        const task = next.tasks.find(row => row.id === attempt.taskId);
        if (task) {
          task.status = status;
          const worker = next.agents.find(row => row.id === task.workerId);
          if (worker) worker.status = status;
        }
        if (id) fusionEvent(next, 'native_question', { workId: attempt.workId, taskId: attempt.taskId,
          attemptId, bindingId: binding.id, text: state.waitingText || '', nativeRequest: request }, id);
        const attention = firstRequest && fusionStatusEvent(state, native);
        if (attention) attempt.outboundEvent = { type: attention[0], state: attention[1], occurrence: attention[2],
          at: Date.now(), continuation: { source: 'fusion_runner', task_id: attempt.taskId, thread_id: native.threadId || '',
            project: run.works.find(row => row.id === attempt.workId)?.project?.root || '',
            waiting_reason: attention[0] === 'question_required' ? 'native_question' : 'native_permission',
            next_action: 'approve_task' } };
      });
      if (firstRequest) {
        const attention = fusionStatusEvent(state, native);
        const current = runtime.current();
        if (attention && current) publishFusionTaskEvent(run, current, ...attention);
      }
      if (waiting) {
        const previous = this.live.get(attemptId);
        if (!previous || JSON.stringify(previous) !== JSON.stringify(snapshot)) {
          this.live.set(attemptId, snapshot);
          stateOfFusionRun(run).notify(run);
        }
      } else if (this.live.delete(attemptId)) stateOfFusionRun(run).notify(run);
      if (id) this.onEvent();
    }).catch(error => stateOfFusionRun(run).report('interaction', error, run)).finally(() => {
      runtime.interactionRead = null;
      if (!runtime.done && runtime.interactionAgain) {
        runtime.interactionAgain = false;
        this.observeInteractions(runtime, native, current);
      }
    });
  }
  async stop(attemptId) {
    const runtime = this.active.get(attemptId);
    if (runtime?.remoteBinding) {
      if (runtime.stoppingJob) return runtime.stoppingJob;
      const { target, call } = this.workerCoreRoute(runtime.run, runtime.remoteBinding);
      const taskId = runtime.verifiedRemoteTaskId;
      if (!taskId) return;
      runtime.stoppingJob = (async () => {
        const id = 'fusion-cancel:' + attemptId;
        const params = { task_id: taskId, client_request_id: id };
        const effect = recovering => hubWorkerEffect(call, target, 'cancel_task', params, recovering);
        return runNativeEffect(runtime.run, { id, kind: 'native-stop', data: { attemptId, taskId },
          canSettle: () => !this.disposed, recover: () => effect(true) }, () => effect(false));
      })().finally(() => { runtime.stoppingJob = null; });
      return runtime.stoppingJob;
    }
    if (!runtime?.current || runtime.stoppingJob) return runtime?.stoppingJob;
    const { provider, context, run, binding } = runtime;
    const { native } = runtime.current();
    if (!native || runtime.current().nativeTerminal || runtime.current().stopOutcomeUnknown) return;
    if (run.effects.some(row => row.id === nativeStopId(attemptId, native))) return;
    runtime.stoppingJob = withSessionMutation(binding, 'fusion', async () => {
      const turn = await provider.readTurn(this, context, {
        id: native.messageId, attemptId, generationId: native.generationId,
      });
      if (turn.ended) { runtime.changed(); return; }
      if (!turn.current || !matchesNativeTurn(native, turn))
        throw new Error('原生已不在该任务轮次，不能停止其他执行');
      await runNativeStop(run, attemptId, native, () => !this.disposed, () => provider.stop(this, context, native));
      runtime.changed();
    }).finally(() => { runtime.stoppingJob = null; });
    return runtime.stoppingJob;
  }
  async nativeAction(run, attemptId, action, requestId) {
    const attempt = run.attempts.find(row => row.id === attemptId);
    if (!attempt || attempt.bindingId !== action.bindingId) throw new Error('请求不属于这个任务 Binding');
    if (!attempt.native?.turnId) throw new Error('该次执行没有已核对的原生轮次');
    const binding = run.bindings.find(row => row.id === attempt.bindingId);
    if (!binding || binding.app !== attempt.app || binding.threadId !== attempt.native.threadId)
      throw new Error('原生交互不属于该次执行的 Binding');
    const ended = attempt.endedAt || attempt.nativeTerminal;
    if (binding.remote) {
      if (ended) throw new Error('该次执行不在可交互的原生轮次');
      const waiting = this.live.get(attemptId)?.remoteWaiting;
      if (!waiting || waiting.id !== action.id
          || waiting.kind !== (action.kind === 'remotePermission' ? 'permission' : action.kind === 'remoteQuestion' ? 'question' : ''))
        throw new Error('远端审批已过期或不属于该原生任务');
      if (waiting.kind === 'permission' && !['once', 'reject'].includes(action.reply))
        throw new Error('远端审批只能单次允许或拒绝');
      if (waiting.kind === 'question' && (!Array.isArray(action.answers)
          || !action.answers.length || action.answers.some(row => !Array.isArray(row) || row.some(v => typeof v !== 'string'))))
        throw new Error('远端问题答案格式无效');
      const id = 'native-input:' + attemptId + ':' + waiting.kind + ':' + waiting.id;
      const { target, call } = this.workerCoreRoute(run, binding);
      if (!attempt.remoteTaskId) throw Error('operation_receipt_unconfirmed');
      const params = { task_id: attempt.remoteTaskId, request_id: waiting.id, kind: waiting.kind,
        client_request_id: 'fusion-approval:' + hubDigest(id) };
      if (waiting.kind === 'permission') params.decision = action.reply;
      else params.answers_json = JSON.stringify(action.answers);
      const previous = run.effects.find(row => row.id === id);
      if (previous?.data.decision && previous.data.decision !== params.decision) throw Error('operation_id_conflict');
      if (previous && waiting.kind === 'question') throw Error('operation_receipt_unconfirmed');
      const effect = recovering => hubWorkerEffect(call, target, 'approve_task', params, recovering);
      await runNativeEffect(run, { id, kind: 'native-input',
        data: { attemptId, native: attempt.native, requestId, identity: waiting.id,
          ...(params.decision && { decision: params.decision }) },
        canSettle: () => !this.disposed, recover: () => effect(true) }, () => effect(false));
      this.live.delete(attemptId);
      stateOfFusionRun(run).notify(run);
      return;
    }
    return withSessionMutation(binding, 'fusion', async () => {
      const context = await this.openBinding(run, binding);
      try {
        const provider = this.providerFor(context), native = attempt.native;
        // Session-scoped questions have their own durable native delivery boundary.
        if (provider.sessionInteraction?.(action)) return await provider.interaction(this, context, action, native);
        if (ended) throw new Error('该次执行不在可交互的原生轮次');
        const turn = await provider.readTurn(this, context, { id: native.messageId, generationId: native.generationId, attemptId });
        if (!turn.current || turn.ended || !matchesNativeTurn(native, turn)
            || run.attempts.find(row => row.id === attemptId)?.nativeTerminal) throw new Error('该次执行已结束或已离开原生轮次');
        const identity = action.id || action.item || action.actionId;
        const choice = action.kind === 'question' && ['option', 'prev', 'next'].includes(action.part)
          || provider.requiresRequestId?.(action);
        if (!identity || choice && !requestId) throw new Error('缺少原生交互身份');
        const id = `native-input:${attemptId}:${native.turnId}:${identity}:${choice ? requestId : ''}`;
        const submit = await provider.prepareInteraction?.(this, context, action, native);
        // Native answers may contain secrets. Record the request identity without its values.
        await runNativeEffect(run, { id, kind: 'native-input', data: { attemptId, native, requestId, identity }, canSettle: () => !this.disposed },
          submit || (() => provider.interaction(this, context, action, native)));
      } finally { await this.close(context); }
    });
  }
  dispose() {
    this.disposed = true;
    for (const runtime of this.active.values()) runtime.abort.abort(new Error('Fusion 观察已关闭'));
    this.live.clear();
  }
  async readBinding(controller, bindingId, history = false, before = null) {
    const binding = controller.bindings.find(row => row.id === bindingId);
    if (!binding) throw new Error('没有这个原生 Binding');
    if (binding.remote) {
      const { target, call } = this.workerCoreRoute(controller, binding);
      const task = controller.attempts.findLast(row => row.bindingId === binding.id);
      const taskId = task?.remoteTaskId;
      const status = target && taskId ? await call(target, 'read_task_output', { task_id: taskId }) : undefined;
      const output = (status?.task_id === taskId && status?.output) || task?.result?.text;
      return { binding, chat: { earlier: false, items: [
        ...(task?.prompt ? [{ k: 'human', t: task.prompt }] : []),
        ...(output ? [{ k: 'assistant', t: output }] : []),
      ] } };
    }
    const context = await this.openBinding(controller, binding);
    try {
      const provider = this.providerFor(context);
      const chat = await provider.content(this, context, history, before);
      const { threadId, cwd, host } = context.native;
      if (chat?.thread && chat.thread !== threadId) throw new Error('读到的历史不属于该 Fusion 会话');
      return { binding, chat: chat?.items ? chatForWire(chat, {
        root: cwd, host,
        childRoots: provider.childRoots?.(context),
      }) : chat };
    } finally { await this.close(context); }
  }
  async cleanupBinding(controller, binding, { archiveOnly = false } = {}) {
    const owned = controller.bindings.find(row => row.id === binding.id && row.app === binding.app
      && row.windowId === binding.windowId && (row.threadId
        ? sameNativeConversation(row, binding) : row.threadId === binding.threadId)
      && row.project.id === binding.project.id);
    if (!owned) throw new Error('原生会话不属于该 Fusion 工作台的 Binding');
    binding = owned;
    if (binding.remote) {
      throw Error('remote_session_managed_by_target_core');
    }
    const id = `native-cleanup:${binding.id}`;
    const saved = controller.effects.find(row => row.id === id && row.kind === 'native-cleanup' && row.status === 'done'
      && row.data.threadId === binding.threadId);
    const result = saved?.receipt || await this.#cleanupNativeBinding(controller, binding, id, archiveOnly);
    if (archiveOnly && result.action !== 'archive') throw new Error('native_session_archive_unsupported');
    try {
      if (result.action !== 'close' && this.providers.projectsToSessionLibrary(binding.app)) publishSessionCleanup(binding.app, binding.threadId, result.action, binding.windowId);
    }
    catch (error) {
      stateOfFusionRun(controller).report('catalog', error, controller);
      throw error;
    }
    return { ...result, app: binding.app, threadId: binding.threadId, at: Date.now() };
  }
  async #cleanupNativeBinding(controller, binding, id, archiveOnly) {
    const provider = this.providers.forBinding(binding);
    const context = await this.openProviderBinding(provider, binding, { archived: true });
    try {
      const state = await provider.cleanupState(this, context);
      const action = state.action ?? provider.cleanupAction;
      if (archiveOnly && action !== 'archive') throw new Error('native_session_archive_unsupported');
      if ((archiveOnly || action === 'close') && !state.exists && !state.archived) throw new Error('native_session_missing');
      if (state.exists && fusionProject(state.context.cwd, state.context.host || '')?.id !== binding.project.id)
        throw new Error('原生会话目录与该 Binding 项目不一致，未执行清理');
      if (state.running) throw new Error(archiveOnly ? 'session_busy_or_waiting' : '原生会话仍在运行，请先停止并核对');
      const data = { bindingId: binding.id, threadId: binding.threadId };
      if (!state.exists || state.archived) {
        const receipt = { confirmed: true, action: state.archived ? 'archive' : 'delete', already: true };
        commitFusion(controller, next => Object.assign(fusionEffect(next, 'native-cleanup', data, id),
          { status: 'done', receipt, endedAt: Date.now() }));
        return receipt;
      }
      if (provider.cleanupSupported === false) throw new Error('native_session_archive_unsupported');
      let receipt;
      await runNativeEffect(controller, { id, kind: 'native-cleanup', data }, async () => {
        receipt = await provider.cleanup(this, context, action);
        const confirmedAction = action === 'close' ? confirmedFusionClose(receipt)
          : ['delete', 'archive'].includes(receipt?.action);
        if (receipt?.confirmed !== true || !confirmedAction)
          throw new Error('原生会话尚未确认清理完成');
      }, next => { next.effects.find(row => row.id === id).receipt = receipt; });
      return receipt;
    } finally { await this.close(context); }
  }
}
