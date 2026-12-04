import { withSessionMutation } from '../session/mutation.mjs';
import { timing } from '../task-timing.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Cdp, cdpRead } from '../cdp.mjs';
import { NativeCdp, nativeWindow } from '../native-windows.mjs';
import { EDITORS } from '../config.mjs';
import { editorWorkbenches } from '../windows.mjs';
import { editorRoots } from '../../lib/files.mjs';
import { findBin, localFilePath } from '../../lib/platform.mjs';
import { helpersCall } from '../page/build.mjs';
import { rememberFusionSession } from '../project-windows.mjs';
import { fusionProject, commitFusion, fusionEvent, fusionEffect, stateOfFusionRun, NATIVE_UNSETTLED, observeFusionDispatch } from './state.mjs';
import { automaticSessionReason, rememberRoutingSettings, routingEffort, routingKey, routingSettingsIndex } from '../agent/task-routing.mjs';
import { nativeDefaultApproval, newTaskApprovalMode } from '../agent/new-task-approval.mjs';
import { fusionStatusEvent, publishFusionTaskEvent } from './task-events.mjs';
import { assertNativeSessionUnclaimedByTask, reconcileNativeSessionTaskClaim } from '../session/task-ownership.mjs';
import { nativeCostSnapshot } from './cost.mjs';
import { fusionModelCatalog } from './model-catalog.mjs';
import { FUSION_TOOLS, fusionControllerPrompt, fusionTaskInput } from './control.mjs';
import { fusionProviders, UI_AGENT_REGISTRY } from '../agents/registry.mjs';
import { agentDefinitions, taskSessionKey } from '../agents/definitions.mjs';
import { chatForWire } from '../chat-images.mjs';
import { publishSessionCleanup, publishSessionChange } from '../../lib/session-library.mjs';
import { runNativeEffect, recordNativeTerminal } from './effects.mjs';
import { remotePeerProject, verifyRemotePeerProject, executeRemotePeer, stopRemotePeer, closeRemotePeer, readRemotePeer, answerRemotePeer } from './remote-peer.mjs';

const executeFile = promisify(execFile);

export async function fusionWorkspaceSnapshot(project, scope = []) {
  if (project.host) return { available: false, reason: '远程工作区差异需由原生 Agent 提供证据', at: Date.now() };
  const git = findBin('git');
  const root = localFilePath(project.root);
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 5000, windowsHide: true };
  const paths = scope.length ? scope.map(value => localFilePath(value)) : ['.'];
  const scopedFiles = await Promise.all(scope.map(async name => {
    const file = path.resolve(root, localFilePath(name));
    try {
      const stat = await fs.stat(file);
      return { path: name, exists: true, directory: stat.isDirectory(),
        ...(stat.isFile() ? { sha256: crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex') } : {}) };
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
    onEvent = () => {}, catalog = fusionModelCatalog, receiptTimeout = timing('fusion_receipt'),
    receiptGrace = timing('fusion_receipt_grace'), evidenceTimeout = timing('fusion_usage') } = {}) {
    this.providers = providers;
    this.contextProviders = new WeakMap();
    this.providerFor = context => this.contextProviders.get(context) || providerFor(context);
    this.adapterRegistry = adapterRegistry;
    this.receiptTimeout = receiptTimeout;
    this.receiptGrace = receiptGrace;
    this.evidenceTimeout = evidenceTimeout;
    this.catalog = catalog;
    this.live = new Map();
    this.onEvent = onEvent;
    this.active = new Map();
    this.mainProjects = new Map();
  }
  commit(run, edit) { return commitFusion(run, edit); }
  async carriers(app) {
    const editor = EDITORS.find(row => row.app === app);
    if (!editor) throw new Error('未知执行软件');
    const provider = this.providers.get(app, 'window');
    if (provider?.carriers) return provider.carriers();
    const pages = await editorWorkbenches(editor.url, 2500);
    return pages
      .map(row => ({ id: row.id, app, editorWs: row.webSocketDebuggerUrl, ws: row.webSocketDebuggerUrl, title: row.title }));
  }
  async softwareCapabilities() {
    const providers = this.providers.list().filter(({ app }) => !this.adapterRegistry || this.adapterRegistry[app]?.discover);
    return Promise.all(providers.map(async ({ app, name, controller, worker }) => {
      try {
        const provider = this.providers.forProject(app, {}, worker ? 'worker' : 'main');
        return { app, name, controller, worker, connected: await provider.connected(this) };
      }
      catch (error) { return { app, name, controller, worker, connected: false, reason: error.message }; }
    }));
  }
  async carrierFor(controller, app, project = controller.project, preferred = '', { prepare = false } = {}) {
    let pages = await this.carriers(app);
    const provider = this.providers.get(app, 'window');
    if (prepare && !project.host && provider?.prepareCarriers) pages = await provider.prepareCarriers(pages);
    if (!pages.length) throw new Error(`${app} 没有已打开且就绪的原生窗口`);
    let page = preferred && pages.find(row => row.id === preferred.replace(/^(cursor|devin|codex):/, ''));
    if (preferred && !page) throw new Error('绑定的原生窗口已关闭，实际执行结果需要核对');
    if (!page) for (const candidate of pages) {
      const editor = new Cdp(candidate.editorWs);
      try {
        await editor.connect();
        if ((await editorRoots(editor, app)).some(root => fusionProject(root.root, root.host || '')?.id === project.id)) { page = candidate; break; }
      } finally { editor.close(); }
    }
    if (!page && !project.host) page = await provider?.projectCarrier?.(pages, project);
    // Codex and Devin accept a working directory independently of the editor's folder.
    if (!page && !agentDefinitions[app]?.fusion?.projectBoundCarrier) page = pages[0];
    if (!page && prepare) return null;
    if (!page) {
      const { Session } = await import('../session.mjs');
      const projectSession = new Session({ readyState: 1, send() {} }, controller.deviceId, { fusionBinding: true });
      projectSession.app = app;
      try {
        if (project.host) await projectSession.attach({ id: app, project });
        else await projectSession.withFocus(() => projectSession.useProject(project.root, false, '', '', '', { reuseOnly: true }));
        if (projectSession.pendingProject?.trust) throw new Error('请先在原生应用中确认该项目的信任请求');
        if (!projectSession.bindingReady) throw new Error('项目原生窗口尚未就绪');
        const windowId = projectSession.windowId.replace(/^(cursor|devin|codex):/, '');
        page = (await this.carriers(app)).find(row => row.id === windowId);
        if (!page) throw new Error('所选项目的原生窗口已关闭');
      } finally { projectSession.dispose(); }
    }
    return this.openCarrier(page, project);
  }
  async openCarrier(page, project, active = true) {
    const { app } = page;
    const cdp = new NativeCdp(page.ws, app);
    const source = nativeWindow(cdp);
    try {
      await cdp.connect();
      source.win ||= { app, id: page.id, pageId: page.id, ws: page.ws, editorWs: page.editorWs };
      const threadId = active ? await cdp.evaluate(helpersCall('activeThread()')) || '' : '';
      const provider = this.providers.get(app, 'window');
      const native = provider?.initialContext
        ? await provider.initialContext(cdp, project, threadId)
        : { app, threadId: '', host: project.host || '', cwd: '', roots: [] };
      return { app, page, cdp, source, native, leaseId: crypto.randomUUID() };
    } catch (error) { await this.close({ cdp, source }); throw error; }
  }
  call(context, code, native = context.native) {
    return this.providers.get(context.app, 'window')?.callCarrier?.(context, code, native)
      ?? context.cdp.evaluate(helpersCall(code, native));
  }
  async close(context) {
    if (!context || context.backend) return;
    try {
      if (context.pinned) await this.providers.get(context.app, 'window')?.releaseCarrier?.(this, context);
    } finally {
      context.cdp.close();
      const source = context.source;
      if (!source.watching && !source.clients.size && !source.conversations.size && !source.listeners.size) source.close();
    }
  }
  async openBinding(controller, binding, windowId = binding.windowId, { routingOnly = false } = {}) {
    const provider = this.providers.forWindow(binding.app, binding.windowId, binding.role);
    if (provider.windowId) return this.openProviderBinding(provider, binding, { routingOnly });
    if (binding.role === 'main') return this.#openMainCarrier(binding, context => this.bindCarrier(binding, context));
    const context = await this.carrierFor(controller, binding.app, binding.project, binding.reuseWindow ? binding.windowId : windowId);
    return this.bindCarrier(binding, context);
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
  async #openMainCarrier(binding, inspect) {
    const pages = await this.carriers(binding.app);
    const previous = pages.find(page => page.id === binding.windowId.replace(/^(cursor|devin|codex):/, ''));
    const errors = [];
    for (const page of [previous, ...pages.filter(row => row !== previous)].filter(Boolean)) {
      try { return await inspect(await this.openCarrier(page, binding.project, false)); }
      catch (error) { errors.push(error.message); }
    }
    throw new Error(`${binding.app} 主会话的原生工具未连接：${errors[0] || '没有已打开的原生窗口'}`);
  }
  async bindCarrier(binding, context) {
    try {
      context.native = { app: binding.app, threadId: binding.threadId, host: binding.host || '', cwd: binding.project.root,
        roots: [{ root: binding.project.root, host: binding.host || '' }] };
      const provider = this.providerFor(context);
      if (binding.role === 'main') {
        const identity = await provider.info(this, context, 'context');
        if (identity.app !== binding.app || identity.threadId !== binding.threadId
            || fusionProject(identity.cwd, identity.host || '')?.id !== binding.project.id)
          throw new Error('这个窗口未找到同一主会话及项目');
      }
      const actual = await provider.info(this, context, 'bind', context.leaseId);
      context.pinned = !!this.providers.get(binding.app, 'window')?.releaseCarrier;
      if (actual.app !== binding.app || actual.threadId !== binding.threadId
          || fusionProject(actual.cwd, actual.host || '')?.id !== binding.project.id)
        throw new Error('原生会话目录与该任务项目不一致，未切换任何普通窗口');
      context.native = actual;
      this.contextProviders.set(context, provider);
      return context;
    } catch (error) { await this.close(context); throw error; }
  }
  async prepareProject(controller, selection = {}) {
    const { main, project } = controller;
    const provider = this.providers.forProject(main.app, project, 'main', main.windowId);
    if (provider.windowId) {
      await provider.prepareProject?.(project);
      if (main.windowId !== provider.windowId) this.commit(controller, next => { next.main.windowId = provider.windowId; });
      return { windowId: provider.windowId };
    }
    const { Session } = await import('../session.mjs');
    let context = this.mainProjects.get(controller.id);
    if (selection.action === 'projectTrust') {
      if (!context) throw new Error('原生项目选择已结束，请重新打开项目');
      await context.confirmProjectTrust(selection.approve === true);
      if (!selection.approve) { this.releaseMainProject(controller); return { declined: true }; }
    } else {
      this.releaseMainProject(controller);
      if (!controller.project.host) {
        const carrier = await this.carrierFor(controller, controller.main.app, controller.project, '', { prepare: true });
        try {
          if (carrier) {
            const { required } = await carrier.cdp.evaluate(helpersCall('workspaceTrustState()'));
            if (!required) {
              await provider.prepareTrustedProject?.(Session, controller, carrier);
              this.commit(controller, next => { next.main.windowId = carrier.page.id; });
              return { windowId: controller.main.windowId };
            }
            if (!agentDefinitions[controller.main.app]?.fusion?.projectBoundCarrier) throw new Error('请先在原生应用中确认工作区信任');
          }
        } finally { await this.close(carrier); }
      }
      context = new Session({ readyState: 1, send: raw => {
        const message = JSON.parse(raw);
        if (message.t === 'status' && message.ok === false) context.projectError = message.msg;
      } }, controller.deviceId, { fusionBinding: true });
      context.app = controller.main.app;
      this.mainProjects.set(controller.id, context);
      try {
        if (controller.project.host) await context.attach({ id: controller.main.app, project: controller.project });
        // The user explicitly selected this Fusion project. If no existing window
        // belongs to it, use the ordinary project-opening flow rather than
        // repurposing an unrelated idle Cursor window.
        else await context.withFocus(() => context.useProject(controller.project.root, false, '', '', '', { reuseOnly: false }));
      } catch (error) { this.releaseMainProject(controller); throw error; }
    }
    if (context.pendingProject?.trust) return { trust: { path: context.pendingProject.root } };
    try {
      if (!context.bindingReady) throw new Error(context.projectError || '项目原生窗口尚未就绪');
      this.commit(controller, next => { next.main.windowId = context.windowId.replace(/^(cursor|devin|codex):/, ''); });
      return { windowId: controller.main.windowId };
    } finally { this.releaseMainProject(controller); }
  }
  releaseMainProject(controller) {
    const context = this.mainProjects.get(controller.id);
    this.mainProjects.delete(controller.id);
    context?.dispose();
  }
  async capabilities(controller, app, { worker = false } = {}) {
    const selected = this.providers.forProject(app, controller.project, worker ? 'worker' : 'main',
      app === controller.main.app ? controller.main.windowId : '');
    if (selected.windowId) {
      const models = await selected.models(controller.project.root);
      if (!models.length && selected.modelSource) throw new Error(`未读取到 ${selected.name} 后台模型候选`);
      const snapshot = nativeCostSnapshot(app, models, null, { windowId: selected.windowId, host: '', read: 'native-model-catalog' });
      return this.catalog.enrich(selected.modelSource ? { ...snapshot, source: selected.modelSource } : snapshot);
    }
    if (worker && !controller.project.host) {
      const pages = await this.carriers(app);
      let error = new Error(`${app} 未提供已打开窗口的原生模型`);
      const deadline = AbortSignal.timeout(timing('fusion_routing'));
      for (const page of pages) {
        let context;
        try {
          const models = await cdpRead.run(deadline, async () => {
            context = await this.openCarrier(page, controller.project, false);
            return this.providerFor(context).models(this, context);
          });
          if (models?.length) return this.catalog.enrich(nativeCostSnapshot(app, models, null,
            { windowId: page.id, host: '', read: 'native-model-catalog' }));
        } catch (failure) {
          if (deadline.aborted) throw new Error(`${app} 已打开，但原生模型目录读取超时`);
          error = failure;
        }
        finally { await this.close(context); }
      }
      throw error;
    }
    const main = controller.bindings.find(row => row.id === controller.main.bindingId);
    const context = await this.carrierFor(controller, app, controller.project,
      app === controller.main.app ? main?.windowId || controller.main.windowId || '' : '');
    try {
      const provider = this.providerFor(context);
      if (context.native.threadId && provider.releaseCarrier) {
        await provider.info(this, context, 'bind', context.leaseId);
        context.pinned = true;
      }
      let models = await provider.models(this, context), sourceWindow = context.page.id;
      let catalogError;
      if (!context.native.threadId && !models?.length && provider.alternateModels)
        ({ models, sourceWindow, catalogError } = await provider.alternateModels(this, context, models, sourceWindow));
      if (!models?.length) throw catalogError || new Error('未读取到当前窗口实际原生模型候选');
      return this.catalog.enrich(nativeCostSnapshot(app, models, { available: false, reason: '未读取账号账单；不能推算子任务费用' },
        { windowId: sourceWindow, host: context.native.host, read: 'native-model-catalog' }));
    } finally { await this.close(context); }
  }
  async createBinding(controller, owner, app, project, role, spec, preferred = '', routing) {
    const ownerId = role === 'main' ? '' : owner.id;
    const currentOwner = run => role === 'main' ? run.main : run.agents.find(row => row.id === ownerId);
    let creation = currentOwner(controller).creations?.findLast(row => row.app === app && row.projectId === project.id && !['rejected', 'bound'].includes(row.status)
      && (!row.attemptId || row.attemptId === routing?.attemptId));
    const selected = creation ? this.providers.forWindow(app, creation.windowId, role)
      : this.providers.forProject(app, project, role, preferred);
    const backend = selected.windowId;
    const context = backend ? { app, backend, page: { id: backend }, native: { app, threadId: '', host: '' } }
      : await this.carrierFor(controller, app, project, creation?.windowId || preferred);
    try {
      const provider = backend ? selected : this.providerFor(context);
      let actual;
      if (creation && backend && !(creation.status === 'creating' && creation.nativeCreationPhase === 'preflight')) {
        if (!creation.nativeThreadId) throw Object.assign(new Error(`${app} 后台创建结果无法确认，不能重新创建会话`), { creationUnknown: true });
        actual = (await this.openProviderBinding(provider, { app, threadId: creation.nativeThreadId, project })).native;
      } else if (creation && !backend) {
        const record = await provider.info(this, context, 'creation', creation.id);
        if (record?.status === 'rejected') {
          this.commit(controller, next => Object.assign(currentOwner(next).creations.find(row => row.id === creation.id),
            { status: 'rejected', error: record.error }));
          throw new Error(record.error);
        }
        actual = record?.context;
        const threadId = creation.nativeThreadId || record?.nativeThreadId || (agentDefinitions[app]?.fusion?.clientAssignedThread ? creation.requestedThreadId : '');
        if (!actual && threadId) {
          try {
            actual = await provider.info(this,
              { ...context, native: { ...context.native, threadId, host: project.host || '' } }, 'context');
          } catch (error) { throw Object.assign(error, { creationUnknown: true }); }
          if (actual?.threadId !== threadId) actual = null;
        }
        if (!actual) throw Object.assign(new Error('后台创建结果无法确认，不能重新创建会话'), { creationUnknown: true });
      } else {
        const workspacePlacement = await provider.workspacePlacement?.(this, context, project) ?? null;
        if (!creation) {
          creation = { id: crypto.randomUUID(), requestedThreadId: crypto.randomUUID(), app, projectId: project.id,
            windowId: context.page.id, status: 'creating', startedAt: Date.now(),
            ...(backend ? { nativeCreationPhase:'preflight' } : {}),
            ...(routing ? { attemptId: routing.attemptId, reason: routing.reason } : {}) };
          this.commit(controller, next => { (currentOwner(next).creations ||= []).push(creation); });
        }
        const persistCreation = (phase, fields) => this.commit(controller, next => {
          Object.assign(currentOwner(next).creations.find(row => row.id === creation.id),
            { nativeCreationPhase:phase, nativeCreationObservedAt:Date.now(), ...fields });
        });
        try {
          actual = await provider.create(this, { ...context, native: { ...context.native, host: project.host || '' } }, {
            ...spec, role, requestId: creation.id, root: project.root, threadId: creation.requestedThreadId, workspacePlacement,
            ...(backend ? {
              beforeCreate: () => {
                routing?.beforeCreate?.();
                persistCreation('requested');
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
        ...(role === 'main' && !project.host && !backend ? { reuseWindow: true } : {}),
        ...(creation.mcp ? { mcp: creation.mcp } : {}) };
      this.commit(controller, next => {
        next.bindings.push(binding);
        const owner = currentOwner(next);
        owner.bindingId = binding.id;
        if (routing) Object.assign(next.attempts.find(row => row.id === routing.attemptId),
          { bindingId: binding.id, sessionRoute: 'created', reason: creation.reason || routing.reason });
        Object.assign(owner.creations.find(row => row.id === creation.id), { status: 'bound', bindingId: binding.id });
      });
      try {
        if (this.providers.projectsToSessionLibrary(app)) rememberFusionSession(app, binding.threadId, project, binding.windowId);
      }
      catch (error) { stateOfFusionRun(controller).report('catalog', error, controller); }
      return controller.bindings.find(row => row.id === binding.id);
    } finally { await this.close(context); }
  }
  async prepareMain(controller) {
    this.providers.forProject(controller.main.app, controller.project, 'main', controller.main.windowId);
    if (controller.main.bindingId) return controller.bindings.find(row => row.id === controller.main.bindingId);
    if (!controller.main.windowId && !(await this.prepareProject(controller)).windowId)
      throw new Error('请先确认 Fusion 主项目的工作区信任');
    return this.createBinding(controller, controller.main, controller.main.app, controller.project, 'main',
      { title: controller.title, model: controller.main.model, effort: controller.main.effort,
        instructions: fusionControllerPrompt(controller), tools: FUSION_TOOLS }, controller.main.windowId);
  }
  async workerBinding(controller, task, assignment, attemptId, reroute, beforeCreate) {
    const agent = controller.agents.find(row => row.id === assignment.agentId);
    const work = controller.works.find(row => row.id === task.workId);
    const attempt = controller.attempts.find(row => row.id === attemptId);
    if (attempt.bindingId) return { binding: controller.bindings.find(row => row.id === attempt.bindingId) };
    const ownIds = new Set([agent.bindingId, ...(agent.creations || []).map(row => row.bindingId)]);
    const candidates = controller.bindings.filter(row => ownIds.has(row.id) && row.role === 'worker'
      && row.approval_initialization?.state !== 'blocked'
      && row.app === assignment.app && row.project.id === work.project.id);
    const index = routingSettingsIndex();
    const hint = row => {
      const saved = index[routingKey(row)];
      return saved?.model === assignment.model && saved.effort === routingEffort(row.app, assignment.effort);
    };
    const sameNative = id => controller.bindings.find(row => row.id === id);
    const inUse = binding => controller.attempts.some(row => {
      if (row.id === attemptId || !NATIVE_UNSETTLED.includes(row.status)) return false;
      const current = sameNative(row.bindingId);
      return current?.app === binding.app && (current.host || '') === (binding.host || '')
        && taskSessionKey(binding.app, current) === taskSessionKey(binding.app, binding);
    });
    const peer = remotePeerProject(work.project);
    if (peer) {
      const current = candidates.find(row => row.id === agent.bindingId);
      if (current) return { binding: current };
      verifyRemotePeerProject(work.project);
      if (!agentDefinitions[assignment.app]?.fusion?.peerWorker) throw new Error('远端 RA Peer 目前只允许 OpenCode Worker');
      const id = crypto.randomUUID();
      this.commit(controller, next => {
        next.bindings.push({ id, role: 'worker', app: assignment.app, windowId: 'ra-peer:' + peer.target,
          threadId: 'peer-pending:' + id, host: work.project.host, project: work.project,
          remote: { target: peer.target, workspace: peer.workspace, jobs: [] }, created: Date.now() });
        next.agents.find(row => row.id === agent.id).bindingId = id;
      });
      return { binding: controller.bindings.find(row => row.id === id) };
    }
    const pending = agent.creations?.findLast(row => row.app === assignment.app && row.projectId === work.project.id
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
        context = await this.openBinding(controller, binding, binding.windowId, { routingOnly: true });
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
    const reason = pending?.reason || (reasons.has('target_busy') ? 'target_busy'
      : reasons.has('tuple_unconfirmed') ? 'tuple_unconfirmed' : 'tuple_mismatch');
    const main = controller.bindings.find(row => row.id === controller.main.bindingId);
    return { binding: await this.createBinding(controller, agent, assignment.app, work.project, 'worker', { title: `Fusion · ${task.goal}`,
      model: assignment.model, effort: assignment.effort },
      assignment.app === controller.main.app && (!agentDefinitions[assignment.app]?.fusion?.projectBoundCarrier || main?.project.id === work.project.id) ? main?.windowId || '' : '',
      { attemptId, reason, beforeCreate }) };
  }
  async workerSessionReason(binding, context, assignment) {
    const provider = this.providerFor(context);
    const actual = await provider.info(this, context, context.backend ? 'routingSettings' : 'settings');
    const status = provider.routingStatus ? await provider.routingStatus(context, actual) : (await provider.status(this, context)).state;
    if (actual) this.rememberBindingSettings(binding, actual);
    return automaticSessionReason({ ...assignment, project: binding.project }, { ...binding, workspace: context.native.cwd,
      busy: status?.busy, waiting: status?.waiting, statusKnown: status?.statusKnown !== false && typeof status?.busy === 'boolean' }, actual);
  }
  rememberBindingSettings(binding, actual) {
    rememberRoutingSettings({ ...binding, workspace: binding.project.root }, actual);
  }
  async executeRemoteWorker(run, attemptId, task, work, binding, recovering, validateSubmit, runtime) {
    const current = () => run.attempts.find(row => row.id === attemptId);
    if (!recovering) {
      validateSubmit();
      this.commit(run, next => {
        const attempt = next.attempts.find(row => row.id === attemptId);
        const target = next.tasks.find(row => row.id === task.id);
        const input = fusionTaskInput(next, target, attempt);
        attempt.inputIds = target.inputs.filter(row => !row.deliveredAt).map(row => row.id);
        attempt.prompt = input.prompt;
        attempt.promptContext = input.context;
        attempt.baseline = { available: false, at: Date.now(), reason: '跨机工作区变更需通过授权 RA Peer 核验' };
      });
    }
    runtime.remoteBinding = binding;
    return executeRemotePeer({
      project: binding.project, jobId: attemptId, model: current().model, prompt: current().prompt || '',
      previousJobId: binding.remote.jobs?.at(-1), expectedThreadId: binding.threadId,
      access: task.access, scope: task.scope,
      recovering, signal: runtime.abort.signal, timeoutMs: timing('fusion_peer_deadline'),
      onWaiting: waiting => {
        const previous = this.live.get(attemptId)?.remoteWaiting;
        if (waiting && previous?.id === waiting.id && previous.kind === waiting.kind) return;
        if (!waiting && !previous) return;
        if (waiting) this.live.set(attemptId, { remoteWaiting: waiting, state: { waiting: waiting.id } });
        else this.live.delete(attemptId);
        this.commit(run, next => {
          const row = next.attempts.find(row => row.id === attemptId);
          const currentTask = next.tasks.find(t => t.id === row.taskId);
          if (currentTask) {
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
      onOpen: threadId => this.commit(run, next => {
        const row = next.bindings.find(row => row.id === binding.id);
        row.threadId = threadId;
        row.remote.jobs ||= [];
        if (!row.remote.jobs.includes(attemptId)) row.remote.jobs.push(attemptId);
      }),
      onSubmitting: () => {
        validateSubmit();
        this.commit(run, next => {
          const row = next.attempts.find(row => row.id === attemptId);
          if (row.submission !== 'not_submitted') throw new Error('远端提交已登记或结果未知，不能重复派工');
          Object.assign(row, { status: 'submitting', submission: 'submitting',
            submittedAt: Date.now(), submitIntent: { requestId: attemptId, bindingId: binding.id, threadId: binding.threadId } });
        });
      },
      onSubmitted: (threadId, messageId = 'peer:' + attemptId) => this.commit(run, next => {
        const row = next.attempts.find(row => row.id === attemptId);
        Object.assign(row, { status: 'running', submission: 'submitted',
          native: { threadId, turnId: messageId, messageId } });
      }),
    });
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
          || binding.project.id !== (work?.project || run.project).id)
        throw new Error('Fusion attempt 与已登记原生 Binding 不一致');
      checkCancelled();
      if (current().bindingId !== binding.id) update(attempt => { attempt.bindingId = binding.id; });
      if (binding.remote)
        return await this.executeRemoteWorker(run, attemptId, task, work, binding, recovering, validateSubmit, runtime);
      const context = runtime.context ||= await this.openBinding(run, binding);
      const provider = this.providerFor(context);
      if (context.routingOnly) await provider.loadContext(context);
      Object.assign(runtime, { provider, binding, current, update, stopping });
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
              const input = fusionTaskInput(next, task, attempt);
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
            if (!context.backend) await context.source.conversationView(context.native).watching;
            const ack = await withSessionMutation(binding, 'fusion', async () => {
              checkCancelled();
              if (task && current().sessionRoute === 'reused') {
                const reason = await this.workerSessionReason(binding, context, assignment);
                if (reason !== 'exact_tuple_idle') throw routingChanged(reason);
              }
              const input = { text: prompt, requestId: attemptId, messageId: current().messageId };
              if (task && current().sessionRoute === 'created') {
                const requested = newTaskApprovalMode();
                const record = approval => update((attempt, next) => {
                  attempt.approval_initialization = approval;
                  next.bindings.find(row => row.id === binding.id).approval_initialization = approval;
                });
                if (provider.initializeApproval) input.initializeApproval = async () => {
                  checkCancelled();
                  validateSubmit();
                  const approval = await provider.initializeApproval(binding, requested);
                  record(approval);
                  if (approval.state === 'blocked') throw Error('native_task_approval_initialization_blocked');
                };
                else record(nativeDefaultApproval(binding.threadId, requested));
              }
              const beforeWrite = await provider.readTurn(this, context);
              if (beforeWrite.threadId !== binding.threadId || beforeWrite.turnId && !beforeWrite.ended
                  || (beforeWrite.turnId || '') !== current().beforeTurnId) throw routingChanged('target_busy');
              return provider.submit(this, context, input, () => {
                checkCancelled();
                if (runtime.done) throw new Error('原生观察已关闭，提交尚未发生');
                validateSubmit();
                update(attempt => {
                  if (attempt.submission !== 'not_submitted') throw new Error('Fusion 提交已登记，结果待核对');
                  Object.assign(attempt, { status: 'submitting', submission: 'submitting', submittedAt: Date.now(),
                    submitIntent: { requestId: attemptId, threadId: binding.threadId, bindingId: binding.id,
                      messageId: attempt.messageId || '', beforeTurnId: attempt.beforeTurnId } });
                });
                runtime.armReceiptDeadline();
              }, runtime.changed);
            });
            if (agentDefinitions[context.app]?.fusion?.settingsReceipt && ack?.settings && !this.disposed) update(attempt => {
              const { model, effort } = ack.settings;
              if (model) Object.assign(attempt, { model, effort });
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
        this.usageEvidence(run, () => provider.info(this, context, 'settings')),
        task ? this.workspaceEvidence(run, work.project, task.scope) : null,
      ]);
      return { ...terminal, changes, usage: { native: settings.usage, observedAt: terminal.endedAt,
        basis: settings.usageBasis || '原生未提供可读取的会话用量', actualCost: 'unknown' } };
    } catch (error) {
      const attempt = current();
      if (recovering || !error.workerRoutingReason || attempt.sessionRoute !== 'reused'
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
      try { if (runtime.context) await this.close(runtime.context); }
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
  async workspaceEvidence(run, project, scope) {
    try { return await fusionWorkspaceSnapshot(project, scope); }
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
      if (!context.backend) context.cdp.onclose = error => finish(null, error || new Error('原生窗口连接已关闭'));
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
            const terminal = turn.ended ? { native, text: turn.text || '', completed: !turn.supersededBy && !!turn.completed,
              stopped: !!turn.supersededBy || runtime.stopping(), error: turn.error || '', endedAt: Date.now(),
              ...(turn.supersededBy ? { supersededBy: turn.supersededBy } : {}) } : null;
            const now = Date.now();
            if (terminal || attempt.submission !== 'accepted' || attempt.status === 'unknown' || !attempt.native?.turnId
                || turn.current && (polling || !attempt.nativeObservedAt)) update((row, next) => {
              if (turn.current || terminal) row.nativeObservedAt = now;
              Object.assign(row, { native, submission: 'accepted', acceptedAt: row.acceptedAt || Date.now(),
                status: runtime.stopping() ? 'stopping' : 'running' });
              if (turn.settings?.nativeModel) row.nativeModel = turn.settings.nativeModel;
              delete row.error; delete row.outcomeUnknown;
              const task = next.tasks.find(value => value.id === row.taskId);
              for (const input of task?.inputs || []) if (!input.deliveredAt && row.inputIds?.includes(input.id))
                Object.assign(input, { deliveredAt: row.acceptedAt, attemptId, nativeTurnId: native.turnId });
              if (task) task.status = row.status;
              const worker = task && next.agents.find(value => value.id === task.workerId);
              if (worker) worker.status = row.status;
              if (terminal) recordNativeTerminal(next, row, terminal);
            });
            clearTimeout(deadline); deadline = undefined;
            if (terminal) { finish(terminal); return; }
            if (!turn.current) throw new Error('原生已离开该轮次，结果待核对');
            if (runtime.stopping()) this.stop(attemptId).catch(error => {
              stateOfFusionRun(run).report('stop', error, run);
            });
            this.observeInteractions(runtime, native, turn.current);
          } else {
            const rejection = await provider.info(this, context, 'sendError', attemptId);
            if (runtime.done) return;
            if (rejection?.status === 'error' && rejection.outcome === 'rejected')
              throw Object.assign(new Error(rejection.message), { nativeRejected: true });
            if (rejection?.message) runtime.lastError = new Error(rejection.message);
            runtime.armReceiptDeadline();
          }
        } catch (error) {
          if (['CDP_TRANSPORT', 'CODEX_RPC_TIMEOUT'].includes(error?.code) || error?.name === 'TimeoutError') {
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
      const id = waiting && `native-question:${attemptId}:${waiting}`;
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
          attemptId, bindingId: binding.id, text: state.waitingText || '', nativeRequest: waiting }, id);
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
    if (runtime?.remoteBinding) return stopRemotePeer(runtime.remoteBinding.project, attemptId);
    if (!runtime?.current || runtime.stoppingJob) return runtime?.stoppingJob;
    const { provider, context, run, binding } = runtime;
    const { native } = runtime.current();
    if (!native || runtime.current().nativeTerminal || runtime.current().stopOutcomeUnknown) return;
    const id = `native-stop:${attemptId}:${native.turnId}`;
    if (run.effects.some(row => row.id === id)) return;
    runtime.stoppingJob = withSessionMutation(binding, 'fusion', async () => {
      const turn = await provider.readTurn(this, context, {
        id: native.messageId, attemptId, generationId: native.generationId,
      });
      if (turn.ended) { runtime.changed(); return; }
      if (!turn.current || turn.turnId !== native.turnId || turn.threadId !== native.threadId)
        throw new Error('原生已不在该任务轮次，不能停止其他执行');
      await runNativeEffect(run, { id, kind: 'native-stop', data: { attemptId, native }, canSettle: () => !this.disposed }, () => provider.stop(this, context, native));
      runtime.changed();
    }).finally(() => { runtime.stoppingJob = null; });
    return runtime.stoppingJob;
  }
  async nativeAction(run, attemptId, action, requestId) {
    const attempt = run.attempts.find(row => row.id === attemptId);
    if (!attempt || attempt.bindingId !== action.bindingId) throw new Error('请求不属于这个任务 Binding');
    if (attempt.endedAt || attempt.nativeTerminal || !attempt.native?.turnId) throw new Error('该次执行不在可交互的原生轮次');
    const binding = run.bindings.find(row => row.id === attempt.bindingId);
    if (!binding || binding.app !== attempt.app || binding.threadId !== attempt.native.threadId)
      throw new Error('原生交互不属于该次执行的 Binding');
    if (binding?.remote) {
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
      await runNativeEffect(run, { id, kind: 'native-input',
        data: { attemptId, native: attempt.native, requestId, identity: waiting.id },
        canSettle: () => !this.disposed }, async () => {
        const receipt = await answerRemotePeer(binding.project, attemptId, waiting,
          waiting.kind === 'permission' ? action.reply : action.answers);
        if (receipt?.state !== 'answered') throw new Error('远端审批结果尚未确认');
      });
      this.live.delete(attemptId);
      stateOfFusionRun(run).notify(run);
      return;
    }
    return withSessionMutation(binding, 'fusion', async () => {
      const context = await this.openBinding(run, binding);
      try {
        const provider = this.providerFor(context), native = attempt.native;
        const turn = await provider.readTurn(this, context, { id: native.messageId, generationId: native.generationId, attemptId });
        if (!turn.current || turn.ended || turn.threadId !== native.threadId || turn.turnId !== native.turnId
            || run.attempts.find(row => row.id === attemptId)?.nativeTerminal) throw new Error('该次执行已结束或已离开原生轮次');
        const identity = action.id || action.item || action.actionId;
        const choice = action.kind === 'question' && ['option', 'prev', 'next'].includes(action.part)
          || provider.requiresRequestId?.(action);
        if (!identity || choice && !requestId) throw new Error('缺少原生交互身份');
        const id = `native-input:${attemptId}:${native.turnId}:${identity}:${choice ? requestId : ''}`;
        // Native answers may contain secrets. Record the request identity without its values.
        await runNativeEffect(run, { id, kind: 'native-input', data: { attemptId, native, requestId, identity }, canSettle: () => !this.disposed },
          () => provider.interaction(this, context, action, native));
      } finally { await this.close(context); }
    });
  }
  dispose() {
    this.disposed = true;
    for (const runtime of this.active.values()) runtime.abort.abort(new Error('Fusion 观察已关闭'));
    for (const session of this.mainProjects.values()) session.dispose();
    this.mainProjects.clear();
    this.live.clear();
  }
  async readBinding(controller, bindingId, history = false, before = null) {
    const binding = controller.bindings.find(row => row.id === bindingId);
    if (!binding) throw new Error('没有这个原生 Binding');
    if (binding.remote) {
      const jobId = (binding.remote.jobs || []).at(-1);
      if (!jobId) return { binding, chat: { items: [], earlier: false } };
      const status = await readRemotePeer(binding.project, jobId);
      const task = controller.attempts.find(row => row.id === jobId);
      return { binding, chat: { earlier: false, items: [
        ...(task?.prompt ? [{ k: 'human', t: task.prompt }] : []),
        ...(status.text ? [{ k: 'assistant', t: status.text }] : []),
      ] } };
    }
    const context = await this.openBinding(controller, binding, '');
    try {
      const provider = this.providerFor(context);
      const chat = await provider.content(this, context, history, before);
      const { threadId, cwd, host } = context.native;
      if (chat?.thread && chat.thread !== threadId) throw new Error('读到的历史不属于该 Fusion 会话');
      return { binding, chat: chat?.items ? chatForWire(chat, {
        root: cwd, host, wsUrl: context.cdp?.wsUrl,
        childRoots: provider.childRoots?.(context),
      }) : chat };
    } finally { await this.close(context); }
  }
  async renameMain(controller, title) {
    if (!controller.main.bindingId) return { title };
    const binding = controller.bindings.find(row => row.id === controller.main.bindingId && row.role === 'main' && row.app === controller.main.app);
    if (!binding) throw new Error('没有这个原生 Binding');
    const backend = this.providers.forWindow(binding.app, binding.windowId, binding.role).windowId;
    const context = backend ? await this.openBinding(controller, binding)
      : await this.carrierFor(controller, binding.app, binding.project, binding.reuseWindow ? binding.windowId : '');
    if (!backend) context.native = { app: binding.app, threadId: binding.threadId, host: binding.project.host || '', cwd: binding.project.root };
    try {
      const provider = this.providerFor(context);
      let state = await provider.info(this, context, 'name');
      if (!state.exists && !state.reserved) throw new Error('没有找到这个会话');
      if (fusionProject(state.context.cwd, state.context.host || '')?.id !== binding.project.id)
        throw new Error('原生会话目录与该任务项目不一致，未切换任何普通窗口');
      if (state.reserved) return { title, pendingNativeCreation: true };
      let expected = title;
      if (state.title !== title) {
        const unsettled = controller.effects.findLast(row => row.kind === 'native-rename' && row.data.bindingId === binding.id
          && ['executing', 'outcomeUnknown'].includes(row.status));
        if (unsettled && state.title !== unsettled.data.title)
          throw new Error('上次原生改名结果待核对，请检查桌面会话名称');
        const id = crypto.randomUUID();
        await runNativeEffect(controller, { id, kind: 'native-rename', data: { bindingId: binding.id, threadId: binding.threadId, title } }, async () => {
          const result = await provider.action(this, context, 'rename', title);
          if (!result?.confirmed) throw new Error('桌面端尚未确认会话操作完成，请刷新列表查看');
          expected = result.title;
        });
        state = await provider.info(this, context, 'name');
      }
      if (!state.exists || !state.title || state.title !== expected) throw new Error('桌面端尚未确认会话操作完成，请刷新列表查看');
      if (this.providers.projectsToSessionLibrary(binding.app))
        publishSessionChange(binding.app, binding.threadId, { action: 'rename', title: state.title });
      return { confirmed: true, title: state.title, app: binding.app, threadId: binding.threadId };
    } finally { await this.close(context); }
  }
  async cleanupBinding(controller, binding, { archiveOnly = false } = {}) {
    if (binding.remote) {
      const id = 'native-cleanup:' + binding.id;
      const saved = controller.effects.find(row => row.id === id && row.status === 'done');
      if (saved?.receipt?.confirmed) return saved.receipt;
      for (const jobId of binding.remote.jobs || []) {
        const result = await closeRemotePeer(binding.project, jobId);
        if (result.state !== 'closed') throw new Error('远端原生会话未确认删除，保留任务记录');
      }
      const receipt = { confirmed: true, action: 'delete' };
      this.commit(controller, next => Object.assign(fusionEffect(next, 'native-cleanup',
        { bindingId: binding.id, threadId: binding.threadId }, id),
        { status: 'done', receipt, endedAt: Date.now() }));
      return { ...receipt, app: binding.app, threadId: binding.threadId, at: Date.now() };
    }
    const id = `native-cleanup:${binding.id}`;
    const saved = controller.effects.find(row => row.id === id && row.kind === 'native-cleanup' && row.status === 'done'
      && row.data.threadId === binding.threadId);
    const result = saved?.receipt || await this.#cleanupNativeBinding(controller, binding, id, archiveOnly);
    if (archiveOnly && result.action !== 'archive') throw new Error('native_session_archive_unsupported');
    try {
      if (this.providers.projectsToSessionLibrary(binding.app)) publishSessionCleanup(binding.app, binding.threadId, result.action);
    }
    catch (error) {
      stateOfFusionRun(controller).report('catalog', error, controller);
      throw error;
    }
    return { ...result, app: binding.app, threadId: binding.threadId, at: Date.now() };
  }
  async #cleanupNativeBinding(controller, binding, id, archiveOnly) {
    const inspect = async context => {
      context.native = { app: binding.app, threadId: binding.threadId, host: binding.project.host || '', cwd: binding.project.root };
      try {
        const provider = this.providerFor(context);
        if (archiveOnly && provider.cleanupAction !== 'archive') throw new Error('native_session_archive_unsupported');
        const state = await provider.cleanupState(this, context);
        if (archiveOnly && !state.exists && !state.archived) throw new Error('native_session_missing');
        if (state.exists && fusionProject(state.context.cwd, state.context.host || '')?.id !== binding.project.id)
          throw new Error('原生会话目录与该 Binding 项目不一致，未执行清理');
        return { context, provider, state };
      } catch (error) { await this.close(context); throw error; }
    };
    const selected = this.providers.forWindow(binding.app, binding.windowId, binding.role);
    const { context, provider, state } = selected.callCarrier && binding.role === 'main' && !selected.windowId
      ? await this.#openMainCarrier(binding, inspect)
      : await inspect(selected.windowId ? await this.openProviderBinding(selected, binding, { archived: true })
        : await this.carrierFor(controller, binding.app, binding.project, binding.reuseWindow ? binding.windowId : ''));
    try {
      if (state.running) throw new Error(archiveOnly ? 'session_busy_or_waiting' : '原生会话仍在运行，请先停止并核对');
      // Cursor throws this guard BEFORE any native delete. Keep it out of the
      // uncertain-effect journal, so a later QA session can make it deletable.
      if (agentDefinitions[binding.app]?.fusion?.guardSingleSession && state.deletionBlocked && state.exists && !state.archived)
        throw new Error('Cursor 当前只有一个原生会话，清空不能代替删除或归档');
      const prior = controller.effects.find(row => row.id === id);
      if (agentDefinitions[binding.app]?.fusion?.guardSingleSession && prior?.status === 'outcomeUnknown'
          && /^Error: Cursor 当前只有一个原生会话，清空不能代替删除或归档/.test(prior.error || '')) {
        // Existing v517 records captured this exact pre-native guard as
        // outcomeUnknown. Its throw site precedes delete, proving no write.
        commitFusion(controller, next => {
          const effect = next.effects.find(row => row.id === id);
          effect.status = 'preflightRejected';
          effect.preflightError = effect.error;
          effect.preflightRejectedAt = Date.now();
        });
      }
      const data = { bindingId: binding.id, threadId: binding.threadId };
      if (!state.exists || state.archived) {
        const receipt = { confirmed: true, action: state.archived ? 'archive' : 'delete', already: true };
        commitFusion(controller, next => Object.assign(fusionEffect(next, 'native-cleanup', data, id),
          { status: 'done', receipt, endedAt: Date.now() }));
        return receipt;
      }
      let receipt;
      await runNativeEffect(controller, { id, kind: 'native-cleanup', data }, async () => {
        receipt = await provider.cleanup(this, context);
        if (receipt?.confirmed !== true || !['delete', 'archive'].includes(receipt.action))
          throw new Error('桌面端尚未确认删除或归档完成');
      }, next => { next.effects.find(row => row.id === id).receipt = receipt; });
      return receipt;
    } finally { await this.close(context); }
  }
}
