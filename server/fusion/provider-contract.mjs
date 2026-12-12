// Fusion works with native bindings and attempts. The MCP Task Adapter has its own contract.
const operations = ['create', 'submit', 'stop', 'status', 'subscribe', 'interaction', 'models',
  'open', 'info', 'readTurn', 'content', 'cleanupState', 'cleanup', 'connected'];
const controllerOperations = ['bindController', 'unbindController', 'toolRequests', 'replyTool', 'toolReplyReceipt'];
// A native collaboration provider reads observations keyed by exact turn ID.
// An empty list means the turn has no agent evidence. A missing key means unknown.
// cachedOnly returns a Map synchronously. Other reads may query the native transport.

export function fusionRouteCapabilities(provider) {
  return { controller: provider.controller, worker: provider.worker, transport: provider.transport,
    worker_collaboration: provider.worker ? provider.workerTools || provider.peerTools ? 'live' : 'next_turn_inbox' : 'unsupported',
    live_steering: typeof provider.steerCollaboration === 'function',
    native_agents: typeof provider.observeNativeAgents === 'function' };
}

export function fusionWorkerCollaboration(task, attempt, provider) {
  if (task.workerProject) return 'next_turn_inbox';
  if (attempt?.workerCollaboration) return attempt.workerCollaboration;
  if (provider && fusionRouteCapabilities(provider).worker_collaboration === 'next_turn_inbox') return 'next_turn_inbox';
  return attempt?.acceptedAt ? 'unknown' : 'pending';
}

export function confirmedFusionClose(receipt) {
  return receipt?.confirmed === true && receipt.action === 'close' && (receipt.historyPreserved === true
    || receipt.historyWasEmpty === true && receipt.historyPreserved === false && receipt.nativeCloseOutcome === 'closed');
}

export function defineFusionProvider(definition, kind, provider) {
  const route = definition?.fusion?.routes?.[kind];
  const required = [...operations, ...(provider?.controller ? ['action'] : []),
    ...(provider?.controller ? controllerOperations : [])];
  if (definition?.role !== 'executor' || !route?.windowId || kind === 'window' || !provider || provider.app !== definition.id || provider.kind !== kind
      || provider.name !== definition.name || provider.windowId !== route.windowId
      || provider.transport !== route.transport
      || typeof route.controller !== 'boolean' || typeof route.worker !== 'boolean'
      || provider.controller !== route.controller || provider.worker !== route.worker
      || (route.nativeCollaboration ? typeof provider.observeNativeAgents !== 'function' : provider.observeNativeAgents != null)
      || !provider.controller && !provider.worker || required.some(name => typeof provider[name] !== 'function'))
    throw new Error(`Invalid Fusion provider: ${definition?.id || provider?.app}/${kind}`);
  return Object.freeze(provider);
}

export function createFusionProviderRegistry(registry) {
  const replacements = new Map();
  const routes = app => Object.hasOwn(registry, app) ? registry[app].definition.fusion : undefined;
  const key = (app, kind) => app + '/' + kind;

  function get(app, kind = routes(app)?.kind) {
    if (!Object.hasOwn(routes(app)?.routes || {}, kind)) return null;
    return replacements.get(key(app, kind))?.provider ?? registry[app].fusion?.[kind] ?? null;
  }
  function register(provider, kind = routes(provider.app)?.kind) {
    const identity = key(provider.app, kind);
    const entry = { provider: defineFusionProvider(registry[provider.app]?.definition, kind, provider) };
    replacements.set(identity, entry);
    return () => replacements.get(identity) === entry && replacements.delete(identity);
  }
  function requireProvider(app, kind) {
    const provider = get(app, kind);
    if (!provider) throw new Error(`没有登记 ${app} 的 Fusion 原生传输 ${kind || ''}`.trim());
    return provider;
  }
  function forContext({ app, backend }) {
    const provider = requireProvider(app);
    if (provider.windowId !== backend) throw new Error('未登记 Fusion 原生传输');
    return provider;
  }
  function forProject(app, project, role, address = '') {
    const provider = requireProvider(app);
    if (project?.host)
      throw new Error(`${provider.name} Fusion 仅支持本机项目，请在目标机器的 Remote Agent 上运行 Fusion`);
    if (address && address !== provider.windowId)
      throw new Error('Fusion 已停用窗口传输，请新建后台工作台');
    if (role && !provider[role === 'main' ? 'controller' : 'worker'])
      throw new Error('Fusion 原生传输不支持该执行角色');
    return provider;
  }
  function forBinding(binding) {
    if (!binding.windowId) throw new Error('Fusion Binding 缺少后台传输标识');
    return forProject(binding.app, { host: binding.host || binding.project?.host }, binding.role, binding.windowId);
  }
  const list = () => Object.keys(registry).map(app => get(app)).filter(Boolean);
  const projectsToSessionLibrary = app => registry[app]?.definition.ui?.sessionLibrary === true;
  return Object.freeze({ get, register, requireProvider, forContext, forBinding, forProject, list, projectsToSessionLibrary });
}
