// Static declarations only. Entry order is the established UI/Fusion order.
// MCP schemas and event/catalog entries have their own published order.
const desktopUi = {
  model: true, effort: true, fast: true,
  queue: true, steer: true, queueEdit: true,
  questions: true, approvals: true, attachments: true, fileReferences: false,
  editor: true, terminal: true, settings: true, usage: true,
  fork: false, extraActions: true,
};
const noComposerUi = {
  model: false, effort: false, fast: false, queue: false, steer: false, queueEdit: false,
  questions: false, approvals: false, attachments: false, fileReferences: false,
  editor: false, terminal: false, settings: false, usage: false, fork: false, extraActions: false,
};
const nativeTask = {
  listSessions: true, readSession: true, createSession: true, send: true, readProgress: true,
  exactCancel: true, permissionApproval: true, question: true,
  readSettings: true, updateSettings: true, manageSession: true,
};
const fusionRoles = { controller: true, worker: true };

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function defineAgentDefinitions(entries) {
  const byId = Object.create(null);
  const names = new Set();
  for (const entry of entries) {
    const { id, name, role, task, fusion } = entry;
    if (Object.hasOwn(byId, id)) throw new Error(`Duplicate agent definition: ${id}`);
    if (names.has(name)) throw new Error(`Duplicate agent name: ${name}`);
    if (!/^[a-z][a-z0-9-]*$/.test(id) || !name
        || !['executor', 'orchestrator'].includes(role) || (role === 'executor') !== Boolean(task))
      throw new Error(`Invalid agent definition: ${id}`);
    if (fusion && (role !== 'executor' || !Object.hasOwn(fusion.routes || {}, fusion.kind)
        || fusion.kind === 'window' || Object.keys(fusion.routes).length !== 1 || !fusion.routes[fusion.kind].windowId
        || !Object.values(task.transports || {}).includes(fusion.routes[fusion.kind].transport)))
      throw new Error(`Invalid Fusion definition: ${id}`);
    if (task && Object.keys(task.transports || {}).length > 1) {
      const routes = task.addressing || {};
      const transportIds = Object.values(task.transports);
      if (!transportIds.includes(task.createTransport) || new Set(transportIds).size !== transportIds.length
          || Object.keys(routes).length !== transportIds.length
          || Object.keys(task.transports).some(kind => !routes[kind])
          || ['windowless', 'otherWindows'].some(flag => Object.values(routes).filter(route => route[flag]).length > 1)
          || new Set(Object.values(routes).map(route => route.windowId).filter(Boolean)).size
             !== Object.values(routes).filter(route => route.windowId).length)
        throw new Error(`Invalid task transport addresses: ${id}`);
    }
    names.add(name);
    byId[id] = freeze(entry);
  }
  return Object.freeze(byId);
}

export const agentDefinitions = defineAgentDefinitions([
  {
    id: 'cursor', name: 'Cursor', role: 'executor',
    ui: { routes: { backgroundUsage: true }, overviewOrder: 4, composer: { queueOnBusy: true }, editorBin: 'cursor', chatgpt: { read: true, requiresWindow: true }, project: { grouped: true, exactWindowsCatalog: true, requireConfirmedRoot: true, recoveryCatalog: 'complete' }, chat: { prefetchThinking: true, reopenComposer: true }, menu: { sharedRead: ['model', 'effort'] }, kind: 'window', connection: true, sessionLibrary: true, cdp: { url: 'CDP_URL', port: 'CDP_PORT', defaultPort: 9222 }, capabilities: { ...desktopUi } },
    task: { order: 2, catalogOrder: 1, transports: { window: 'cursor:cdp', backend: 'cursor:acp' },
      addressing: { window: { otherWindows: true, create: true, identityScope: 'transport' }, backend: { windowId: 'backend', create: true,
        identityScope: 'transport', sendModes: ['idle', 'queue'], fencedSubmission: true, directSubmissionFence: true } },
      createTransport: 'cursor:acp', desktopDispatch: true, legacyDesktopCallback: true,
      exactWindowActions: true, generationBound: true, projectlessContext: true, waitForIdleQueue: true, submissionModes: ['idle', 'queue'],
      capabilities: { ...nativeTask, archiveSession: false, nativeQueue: true, steer: true, raQueue: true,
        closeSession: true, sharedSessionDirectory: false, crossTransportActiveInteraction: false } },
    fusion: { kind: 'acp', modelCatalog: { adaptiveIds: ['default', 'auto', 'Auto', 'auto-smart'],
      adaptiveDescription: 'Cursor 原生 Auto；内部型号未知，按当前软件计费口径比较。' },
      routes: { acp: { transport: 'cursor:acp', windowId: 'backend', sharedMainCapacity: true, ...fusionRoles } } },
  },
  {
    id: 'devin', name: 'Devin', role: 'executor',
    ui: { routes: { backgroundUsage: true }, overviewOrder: 5, composer: { actionProfile: 'devinActions' },
      queue: { edit: 'takeBack', clear: true, send: 'immediate', steer: false }, editorBin: 'devin', terminalLaunchWithoutProxy: true, resolveTextFileLocally: true, chatgpt: { read: true, requiresWindow: true }, window: { verifyInitialSession: true, recoverEmpty: true }, project: { grouped: true, sessionCwd: true, standaloneRestore: true, recoveryCatalog: 'confirmed-missing', recoveryPrefix: 'acp/devin-cli/', removeByArchive: true }, chat: { nativeDetails: true, queueDeliveryReceipt: true, editReturnsDraft: true, nativeTextQuestion: true }, menu: { threadBoundFast: true, fusionPicker: true, confirmListedModel: true }, kind: 'window', connection: true, sessionLibrary: true, cdp: { url: 'DEVIN_CDP_URL', port: 'DEVIN_CDP_PORT', defaultPort: 9223 },
      capabilities: { ...desktopUi, fileReferences: true } },
    task: { order: 3, catalogOrder: 2, transports: { window: 'devin:cdp', backend: 'devin:acp' }, desktopDispatch: true, legacyDesktopCallback: true, workspaceTrustRequired: true,
      addressing: { window: { otherWindows: true, create: true }, backend: { windowId: 'backend', create: true, sendModes: ['idle', 'queue'] } },
      createTransport: 'devin:acp', exactWindowActions: true, cancelBinding: 'turn', waitForIdleQueue: true, submissionModes: ['idle', 'queue'],
      capabilities: { ...nativeTask, nativeQueue: true, steer: true, sharedSessionDirectory: true, crossTransportActiveInteraction: false } },
    fusion: { kind: 'backend',
      routes: { backend: { transport: 'devin:acp', windowId: 'backend', sharedMainCapacity: true, ...fusionRoles } } },
  },
  {
    id: 'codex', name: 'Codex', role: 'executor',
    ui: { editorBin: 'code', composer: { nativeFollow: 'codex' }, chatgpt: { read: true },
      chat: { nativeSendReceipts: true, retryCapacity: true, editUpdatesQueue: true },
      menu: { threadBoundPermission: true, standaloneFastMenu: true, confirmListedModel: true }, routes: { earlyCatalog: true, backgroundUsage: true, backgroundHistory: true },
      kind: 'headless', connection: true, sessionLibrary: true, cdp: { url: 'CODEX_CDP_URL', port: 'CODEX_CDP_PORT', defaultPort: 9224 },
      overviewOrder: 2, capabilities: { ...desktopUi, extraActions: false, permissionReceipt: true, fileReferences: true, fork: true } },
    task: { order: 1, catalogOrder: 0, transports: { backend: 'codex:app-server' },
      addressing: { backend: { windowId: 'backend', create: true } },
      exactWindowActions: true, cancelBinding: 'turn', waitForIdleQueue: true, defaultNewApproval: 'approve_for_me',
      createTransport: 'codex:app-server', submissionModes: ['idle', 'queue', 'now'],
      exclusiveNewApproval: true, capabilities: { ...nativeTask, nativeQueue: true, taskQueue: true, steer: true,
        sharedSessionDirectory: true, crossTransportActiveInteraction: false } },
    fusion: { kind: 'backend', modelCatalog: { providerPrefix: 'openai/' },
      routes: { backend: { transport: 'codex:app-server', windowId: 'backend', sharedMainCapacity: true, ...fusionRoles } } },
  },
  {
    id: 'opencode', name: 'OpenCode', role: 'executor',
    ui: { routes: { backgroundUsage: true }, serviceEntry: true, chatgpt: { read: true, send: true }, nativeLauncher: true, kind: 'api', discoverAtStartup: true, applyNativeRouteLeases: true, overviewOrder: 0, connection: true, sessionLibrary: true,
      capabilities: { ...noComposerUi, model: true, effort: true, questions: true, approvals: true, permissionReceipt: true,
        attachments: true, editor: true, terminal: true, usage: true } },
    task: { order: 0, catalogOrder: 3, createTransport: 'opencode:api', transports: { api: 'opencode:api' }, fencedSubmission: true,
      recoverFencedPreflight: true, creationMode: 'new_opencode_session',
      reconcileEmptyCreation: 'native_opencode_submit_never_dispatched', reconcileRetiredRequests: true, preflightFailureDuringSubmit: true,
      cancellationIsolationBasis: 'native_opencode_cancel_state', approvalViaApi: true,
      defaultEffortAliases: ['default', '默认（服务端）'],
      capabilities: { ...nativeTask } },
    fusion: { kind: 'api', peerWorker: true, routes: { api: { transport: 'opencode:api', windowId: 'opencode', controller: false, worker: true } } },
  },
  {
    id: 'fusion', name: 'Fusion', role: 'orchestrator',
    ui: { kind: 'orchestrator', capabilities: noComposerUi },
  },
  {
    id: 'claude', name: 'Claude', role: 'executor',
    ui: { routes: { backgroundUsage: true }, kind: 'headless', label: 'Claude Code', serviceEntry: true, onDemand: true, composer: { queueOnBusy: true, append: 'claudeCanAppend' }, overviewOrder: 1, connection: true, sessionLibrary: true, capabilities: {
      ...noComposerUi, model: true, effort: true, fast: true, questions: true, approvals: true, permissionReceipt: true, attachments: true, editor: true, fileReferences: true,
      terminal: true, usage: true, queue: true, queueEdit: true, goalPause: false, goalResume: false,
    } },
    task: { order: 4, catalogOrder: 4, createTransport: 'claude:agent-sdk', windowless: true, fencedSubmission: true, transports: { sdk: 'claude:agent-sdk' },
      waitForIdleQueue: true, submissionModes: ['idle', 'queue'],
      directSubmissionFence: true, imageOnlyInput: true, nativeDefaultApproval: true, retainCancelTurn: true,
      capabilities: { ...nativeTask, raQueue: true, steer: true } },
    fusion: { kind: 'sdk', routes: { sdk: { transport: 'claude:agent-sdk',
      windowId: 'claude', controller: true, worker: true, sharedMainCapacity: true } } },
  },
  {
    id: 'agy', name: 'Antigravity', role: 'executor',
    ui: { routes: { backgroundUsage: true }, kind: 'headless', serviceEntry: true, onDemand: true, nativeLauncher: true, overviewOrder: 3, connection: true, sessionLibrary: true, sessionLibraryByTransport: true, capabilities: {
      ...noComposerUi, model: true, effort: true, approvals: true, permissionReceipt: true,
      queue: true, queueEdit: true, attachments: true, fileReferences: true, terminal: true,
    } },
    task: { order: 5, catalogOrder: 5, windowless: true, fencedSubmission: true, directSubmissionFence: true,
      transports: { acp: 'agy:acp', desktop: 'agy:desktop' }, createTransport: 'agy:acp',
      addressing: { acp: { windowless: true, projectAddressedUi: true, identityScope: 'transport' },
        desktop: { windowId: 'desktop', create: true, materializeOnSend: true, requiresProjectPath: true,
          sendModes: ['idle'], identityScope: 'transport' } },
      waitForIdleQueue: true, submissionModes: ['idle', 'queue'],
      imageOnlyInput: true, nativeDefaultApproval: true, retainCancelTurn: true, cancelBinding: 'turn',
      capabilities: { ...nativeTask, archiveSession: false, closeSession: true, raQueue: true, sharedSessionDirectory: false, crossTransportActiveInteraction: false } },
    fusion: { kind: 'acp', routes: { acp: {
      transport: 'agy:acp', windowId: 'agy', controller: true, worker: true,
    } } },
  },
]);

export function executionAgentIds(definitions = agentDefinitions, order = 'order') {
  return Object.values(definitions)
    .filter(entry => entry.role === 'executor' && Number.isSafeInteger(entry.task[order]))
    .sort((a, b) => a.task[order] - b.task[order]).map(entry => entry.id);
}

export const publicAgentCatalog = Object.freeze(Object.values(agentDefinitions).map(({ id, name, role, ui = {} }) => ({
  app: id, name: ui.label || name, role, ...(ui.connection && { connection: true }),
  ...(ui.serviceEntry && { service: true }), ...(ui.onDemand && { onDemand: true }),
  ...(ui.composer && { composer: ui.composer }), ...(ui.queue && { queue: ui.queue }),
})));

export const taskAgentIds = Object.freeze(executionAgentIds());
export const taskCatalogAgentIds = Object.freeze(executionAgentIds(agentDefinitions, 'catalogOrder'));
export const desktopAgentIds = Object.freeze(Object.values(agentDefinitions).filter(entry => entry.ui?.kind === 'window').map(entry => entry.id));
export const connectionAgentIds = Object.freeze(Object.values(agentDefinitions).filter(entry => entry.ui?.connection).map(entry => entry.id));
export const isDesktopDispatchAgent = app => agentDefinitions[app]?.task?.desktopDispatch === true;
export const waitsForIdleQueue = row => row.when === 'queue' && agentDefinitions[row.app]?.task?.waitForIdleQueue === true;

export function taskTransports(task) {
  return Object.entries(task?.transports || {}).map(([kind, transportId]) => ({
    transportId, ...(task.addressing?.[kind] ?? { windowless: !!task.windowless, otherWindows: !task.windowless }),
  }));
}
export function taskTransport(task, windowId, threadId) {
  const routes = taskTransports(task);
  if (windowId) return routes.find(route => route.windowId === windowId)
    ?? routes.find(route => route.otherWindows);
  if (threadId) return routes.find(route => route.windowless);
  return routes.find(route => route.transportId === task?.createTransport) ?? (routes.length === 1 ? routes[0] : undefined);
}
export const isWindowlessTask = (app, windowId) => !windowId
  && taskTransports(agentDefinitions[app]?.task).some(route => route.windowless);
export function isTaskCreationAddress(app, windowId, threadId) {
  if (!windowId || threadId) return false;
  const route = taskTransport(agentDefinitions[app]?.task, windowId);
  return route?.create === true;
}
export function validTaskAddress(app, windowId, threadId) {
  if (windowId && !threadId) return false;
  return !!taskTransport(agentDefinitions[app]?.task, windowId, threadId);
}
export function hasTaskAddress(app, windowId, threadId) {
  return !!threadId && validTaskAddress(app, windowId, threadId);
}
// A project-addressed UI can use its cwd as the window ID. The public
// task API still validates its own narrower address with taskTransport().
export function sessionTransport(app, windowId, transportId) {
  const task = agentDefinitions[app]?.task;
  const routes = taskTransports(task);
  if (transportId) return routes.find(route => route.transportId === transportId);
  if (/^(?:\/|\\|[a-z]:[\\/])/i.test(windowId || '')) {
    const projectRoute = routes.find(route => route.projectAddressedUi);
    if (projectRoute) return projectRoute;
  }
  const fusion = Object.values(agentDefinitions[app]?.fusion?.routes || {}).find(route => route.windowId === windowId);
  return routes.find(route => route.transportId === fusion?.transport) ?? taskTransport(task, windowId, 'session');
}
export function taskSessionKey(app, value) {
  const threadId = value.threadId ?? value.thread_id;
  if (!threadId) return '';
  const windowId = value.windowId ?? value.window_id;
  const route = sessionTransport(app, windowId, value.transportId);
  if (route?.identityScope === 'window') return JSON.stringify([route.transportId, windowId || '', threadId]);
  if (route?.identityScope === 'transport') return JSON.stringify([route.transportId, threadId]);
  return JSON.stringify([threadId]);
}
export function taskSendModes(app, windowId, tracked = false) {
  const task = agentDefinitions[app]?.task;
  const route = taskTransport(task, windowId, windowId ? undefined : 'session');
  if (tracked) return (task?.submissionModes || ['idle']).filter(mode => !route?.sendModes || route.sendModes.includes(mode));
  return route?.sendModes || ['idle', ...((task?.capabilities?.nativeQueue || task?.capabilities?.raQueue) ? ['queue'] : []),
    ...(task?.capabilities?.steer ? ['now'] : [])];
}
export function taskAddressCapability(app, windowId, key) {
  const task = agentDefinitions[app]?.task;
  return (taskTransport(task, windowId, windowId ? undefined : 'session')?.[key] ?? task?.[key]) === true;
}
export const isWindowlessUi = app => ['headless', 'api'].includes(agentDefinitions[app]?.ui?.kind);
export const isWindowAgent = app => agentDefinitions[app]?.ui?.kind === 'window';
export const isHeadlessAgent = app => agentDefinitions[app]?.ui?.kind === 'headless';
export function sharesFusionMainCapacity(app, windowId) {
  return Object.values(agentDefinitions[app]?.fusion?.routes || {})
    .some(route => route.sharedMainCapacity && route.windowId === windowId);
}
