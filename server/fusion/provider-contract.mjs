import { fusionWindowReplacement } from '../agents/definitions.mjs';

// Fusion works with native bindings and attempts. The MCP Task Adapter has its own contract.
const operations = ['create', 'submit', 'stop', 'status', 'subscribe', 'interaction', 'models',
  'info', 'readTurn', 'content', 'cleanupState', 'cleanup', 'connected'];
const controllerOperations = ['bindController', 'unbindController', 'toolRequests', 'replyTool', 'toolReplyReceipt'];

export function defineFusionProvider(definition, kind, provider) {
  const route = definition?.fusion?.routes?.[kind];
  const required = [...operations, ...(kind === 'window' || provider?.controller ? ['action'] : []),
    ...(kind !== 'window' ? ['open'] : []),
    ...(provider?.controller ? controllerOperations : [])];
  if (definition?.role !== 'executor' || !route || !provider || provider.app !== definition.id || provider.kind !== kind
      || provider.name !== definition.name || provider.windowId !== route.windowId
      || provider.transport !== route.transport
      || typeof route.controller !== 'boolean' || typeof route.worker !== 'boolean'
      || provider.controller !== route.controller || provider.worker !== route.worker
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
  function kindForWindow(app, windowId) {
    const fusion = routes(app);
    return Object.keys(fusion?.routes || {}).find(kind => fusion.routes[kind].windowId === windowId && windowId)
      || (fusion?.routes.window ? 'window' : fusion?.kind);
  }
  function forContext({ app, backend }) {
    if (!backend) return requireProvider(app, 'window');
    const kind = kindForWindow(app, backend);
    const provider = requireProvider(app, kind);
    if (provider.windowId !== backend) throw new Error('未登记 Fusion 原生传输');
    return provider;
  }
  function assertLocalProject(provider, project) {
    if (provider.windowId && project?.host)
      throw new Error(`${provider.name} Fusion 仅支持本机项目，请在目标机器的 Remote Agent 上运行 Fusion`);
  }
  function forWindow(app, windowId, role, project) {
    const replacement = project && !project.host && fusionWindowReplacement(routes(app));
    const provider = requireProvider(app, kindForWindow(app, replacement || windowId));
    assertLocalProject(provider, project);
    if (replacement) windowId = replacement;
    if (provider.windowId && provider.windowId !== windowId)
      throw new Error('Fusion Binding 不属于已登记原生传输');
    if (role && !provider[role === 'main' ? 'controller' : 'worker'])
      throw new Error('Fusion 原生传输不支持该执行角色');
    return provider;
  }
  function forBinding(binding) {
    return forWindow(binding.app, binding.windowId, binding.role, { host: binding.host || binding.project.host });
  }
  function forProject(app, project, role, preferred = '') {
    const fusion = routes(app);
    const local = role === 'main' ? fusion?.localController : fusion?.localWorker;
    const kind = !project.host && local && (role === 'worker' || !preferred || preferred === fusion.routes[local].windowId)
      ? local : preferred ? kindForWindow(app, preferred) : fusion?.kind;
    const provider = requireProvider(app, kind);
    assertLocalProject(provider, project);
    if (!provider[role === 'main' ? 'controller' : 'worker'])
      throw new Error('Fusion 原生传输不支持该执行角色');
    return provider;
  }
  const list = () => Object.keys(registry).map(app => get(app)).filter(Boolean);
  const projectsToSessionLibrary = app => registry[app]?.definition.ui?.sessionLibrary === true;
  return Object.freeze({ get, register, requireProvider, forContext, forWindow, forBinding, forProject, list, projectsToSessionLibrary });
}
