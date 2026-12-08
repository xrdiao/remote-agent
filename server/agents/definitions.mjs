import { readdirSync, readFileSync } from 'node:fs';

// Static declarations only. Entry order is the established UI/Fusion order.
// MCP schemas and event/catalog entries have their own published order.
const noComposerUi = {
  model: false, effort: false, fast: false, queue: false, steer: false, queueEdit: false,
  questions: false, approvals: false, attachments: false, fileReferences: false,
  editor: false, terminal: false, settings: false, usage: false, fork: false, extraActions: false,
};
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

const driverRoot = new URL('../drivers/', import.meta.url);
const driverManifests = readdirSync(driverRoot, { withFileTypes: true }).flatMap(entry => {
  if (!entry.isDirectory() || !/^[a-z][a-z0-9-]*$/.test(entry.name)) return [];
  let bytes;
  try { bytes = readFileSync(new URL(entry.name + '/manifest.json', driverRoot), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const manifest = JSON.parse(bytes);
  if (manifest.id !== entry.name || manifest.role !== 'executor' || !Number.isSafeInteger(manifest.registryOrder))
    throw Error('Invalid installed driver manifest: ' + entry.name);
  return [manifest];
});
const fusion = { id: 'fusion', name: 'Fusion', role: 'orchestrator', registryOrder: 4,
  ui: { kind: 'orchestrator', capabilities: noComposerUi } };

export const agentDefinitions = defineAgentDefinitions([...driverManifests, fusion]
  .sort((a, b) => a.registryOrder - b.registryOrder || a.id.localeCompare(b.id)));

export function enabledDriverIds(selection) {
  const installed = driverManifests.map(row => row.id);
  if (selection === undefined) return installed;
  const names = typeof selection === 'string' ? selection.split(',').map(id => id.trim()).filter(Boolean) : selection;
  if (!Array.isArray(names) || names.some(id => !installed.includes(id)))
    throw Error('Invalid enabled driver list');
  return [...new Set(names)];
}

export function executionAgentIds(definitions = agentDefinitions, order = 'order') {
  return Object.values(definitions)
    .filter(entry => entry.role === 'executor' && Number.isSafeInteger(entry.task[order]))
    .sort((a, b) => a.task[order] - b.task[order]).map(entry => entry.id);
}

export const publicAgentCatalog = Object.freeze(Object.values(agentDefinitions).map(({ id, name, role, ui = {} }) => ({
  app: id, name: ui.label || name, role, ...(ui.connection && { connection: true }),
  ...(ui.serviceEntry && { service: true }), ...(ui.onDemand && { onDemand: true }),
  ...(ui.composer && { composer: ui.composer }), ...(ui.queue && { queue: ui.queue }),
  ...(ui.chat && { chat: ui.chat }), ...(ui.menu && { menu: ui.menu }),
  ...(ui.usage && { usage: ui.usage }), ...(ui.window && { window: ui.window }), ...(ui.uiContext && { context: ui.uiContext }),
  ...(ui.brand && { brand: ui.brand }), ...(ui.icons && { icons: ui.icons, assets: ui.assets, versionedIcons: ui.versionedIcons === true }),
  ...(ui.translations && { translations: ui.translations }), capabilities: ui.capabilities,
})));

export function agentCatalogScript(selection) {
  const enabled = JSON.stringify(enabledDriverIds(selection)).replaceAll('<', '\\u003c');
  return 'const knownAgentCatalog = ' + JSON.stringify(publicAgentCatalog, null, 2)
    .replaceAll('<', '\\u003c') + ';\nconst publicAgentCatalog = knownAgentCatalog.filter(row => '
    + "row.role !== 'executor' || " + enabled + '.includes(row.app));\n';
}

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
