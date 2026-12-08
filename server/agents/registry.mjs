import { defineTaskAdapter } from '../agent/task-adapter.mjs';
import { defineFusionProvider } from '../fusion/provider-contract.mjs';
import { agentDefinitions, enabledDriverIds } from './definitions.mjs';
import { CONFIG, EDITORS } from '../config.mjs';
import { defineAgentAdapter } from '../apps/adapter.mjs';
import * as fusion from '../apps/fusion.mjs';
import { AGENT_REGISTRY, installAgentRegistry } from './registry-access.mjs';
export { AGENT_REGISTRY, UI_AGENT_REGISTRY, ADAPTERS, fusionProviders, getFusionProvider,
  getAgent, getUiAdapter, getTaskAdapter } from './registry-access.mjs';

const editor = app => EDITORS.find(item => item.app === app);
const enabled = new Set(enabledDriverIds(process.env.RA_DRIVERS ?? CONFIG.enabled_drivers));
const activeDefinitions = Object.freeze(Object.fromEntries(Object.entries(agentDefinitions)
  .filter(([id, definition]) => definition.role === 'orchestrator' || enabled.has(id))));
const bindings = Object.fromEntries(await Promise.all(Object.values(activeDefinitions).map(async definition => {
  const { id, role } = definition;
  if (role === 'orchestrator') return [id, { implementation: fusion }];
  const { default: bind } = await import(new URL('../drivers/' + id + '/binding.mjs', import.meta.url).href);
  return [id, bind(definition)];
})));

export function createAgentRegistry(definitions, bindings = {}) {
  const registry = Object.create(null);
  for (const id of Object.keys(bindings))
    if (!Object.hasOwn(definitions, id)) throw new Error(`Undeclared agent binding: ${id}`);
  for (const definition of Object.values(definitions)) {
    const { id, name, role, ui, task } = definition;
    const binding = Object.hasOwn(bindings, id) ? bindings[id] : undefined;
    const { adapter, methods, nativeCapabilities, navigation } = binding?.implementation || {};
    const uiAdapter = binding?.implementation ? defineAgentAdapter({
      adapter, methods, nativeCapabilities, navigation, app: id, name, kind: ui.kind, capabilities: ui.capabilities,
      ...(ui.cdp ? { url: editor(id)?.url } : {}),
      ...(binding.discover ? { discover: binding.discover } : {}),
    }) : null;
    if (binding?.task && !task) throw new Error(`Unexpected task adapter: ${id}`);
    const taskAdapter = binding?.task ? defineTaskAdapter(binding.task, task.capabilities) : null;
    const providers = binding?.fusion && Object.freeze(Object.fromEntries(
      Object.entries(binding.fusion).map(([kind, provider]) => [kind, defineFusionProvider(definition, kind, provider)])));
    registry[id] = Object.freeze({ id, name, role, definition, ui: uiAdapter,
      task: taskAdapter, driver: binding?.driver ?? null, overview: binding?.overview, discoverDesktop: binding?.discoverDesktop,
      windowPolicy: binding?.windowPolicy, windowSource: binding?.windowSource, desktopTask: binding?.desktopTask,
      chatImages: binding?.chatImages, phoneConversation: binding?.phoneConversation, peerNative: binding?.peerNative, chatgpt: binding?.chatgpt, fusionQuota: binding?.fusionQuota, fusion: providers || null, lifecycle: binding?.lifecycle });
  }
  return Object.freeze(registry);
}

installAgentRegistry(createAgentRegistry(activeDefinitions, bindings));
export const AGENT_LIFECYCLES = Object.freeze(Object.values(AGENT_REGISTRY).flatMap(agent => agent.lifecycle ? [agent.lifecycle] : []));
