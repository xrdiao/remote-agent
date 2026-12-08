import { createFusionProviderRegistry } from '../fusion/provider-contract.mjs';

export const AGENT_REGISTRY = Object.create(null);
export const UI_AGENT_REGISTRY = Object.create(null);
export const ADAPTERS = Object.create(null);
export const fusionProviders = createFusionProviderRegistry(AGENT_REGISTRY);
export const getFusionProvider = fusionProviders.get;
export const getAgent = app => AGENT_REGISTRY[app];
export const getUiAdapter = app => getAgent(app)?.ui ?? null;
export const getTaskAdapter = app => getAgent(app)?.task ?? null;

export function installAgentRegistry(entries) {
  Object.assign(AGENT_REGISTRY, entries);
  for (const { id, ui } of Object.values(entries)) {
    if (!ui) continue;
    UI_AGENT_REGISTRY[id] = ui;
    ADAPTERS[id] = ui.adapter;
  }
  for (const container of [AGENT_REGISTRY, UI_AGENT_REGISTRY, ADAPTERS]) Object.freeze(container);
}
