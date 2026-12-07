import { backendCodexUsage } from '../drivers/codex/ui/account-usage.mjs';
import { readClaudeQuota } from '../drivers/claude/quota.mjs';
import { readAgyAccountQuota } from '../drivers/agy/quota.mjs';
import { readGrokQuota } from '../drivers/cursor/acp/quota.mjs';
import { readDevinAcpQuota } from '../drivers/devin/quota.mjs';
import { readOpenCodeQuota } from '../drivers/opencode/quota.mjs';
import { createOpenCodeTaskAdapter, fusionOpenCode, openCodeOverview, openCodeDriver, openCodeUi } from '../drivers/opencode/index.mjs';
import { cursorDriver, cursorLifecycle, cursorOverview, cursorTask, cursorUi, fusionGrok } from '../drivers/cursor/index.mjs';
import { devinDriver, devinLifecycle, devinOverview, devinTask, devinUi, fusionDevinAcp } from '../drivers/devin/index.mjs';
import { defineTaskAdapter } from '../agent/task-adapter.mjs';
import { backgroundCodex, codexDriver, codexOverview, codexTask, codexUi as codex } from '../drivers/codex/index.mjs';
import { createFusionProviderRegistry, defineFusionProvider } from '../fusion/provider-contract.mjs';
import { claudeUi as claude, claudeDriver, createClaudeTaskAdapter, claudeOverviewHooks, fusionClaude } from '../drivers/claude/index.mjs';
import { agentDefinitions } from './definitions.mjs';
import { EDITORS } from '../config.mjs';
import { defineAgentAdapter } from '../apps/adapter.mjs';
import * as fusion from '../apps/fusion.mjs';
import { agyDriver, agyDesktopDriver, agyUi, agyOverview, agyQueue, createAgyTaskAdapter, fusionAgy } from '../drivers/agy/index.mjs';

const editor = app => EDITORS.find(item => item.app === app);
const bindings = {
  cursor: { driver: cursorDriver, overview: cursorOverview, implementation: cursorUi, task: cursorTask, discover: cursorDriver.runtime.discover,
    fusionQuota: readGrokQuota, fusion: { acp: fusionGrok }, lifecycle: cursorLifecycle },
  devin: { driver: devinDriver, overview: devinOverview, implementation: devinUi, task: devinTask, discover: devinDriver.runtime.discover,
    fusionQuota: readDevinAcpQuota, fusion: { backend: fusionDevinAcp }, lifecycle: devinLifecycle },
  codex: { driver: codexDriver, overview: codexOverview, implementation: codex, task: codexTask, discover: codexDriver.runtime.discover,
    fusionQuota: options => backendCodexUsage(undefined, options), fusion: { backend: backgroundCodex } },
  opencode: { driver: openCodeDriver, overview: openCodeOverview, implementation: openCodeUi, discover: report => openCodeDriver.runtime.discover(report),
    task: createOpenCodeTaskAdapter(agentDefinitions.opencode), fusionQuota: readOpenCodeQuota, fusion: { api: fusionOpenCode } },
  fusion: { implementation: fusion },
  claude: { driver: claudeDriver, overview: claudeOverviewHooks, implementation: claude, discover: claude.discoverClaude, task: createClaudeTaskAdapter(agentDefinitions.claude),
    fusionQuota: readClaudeQuota, fusion: { sdk: fusionClaude } },
  agy: { driver: agyDriver, overview: agyOverview, implementation: agyUi, discover: agyDriver.runtime.discover,
    task: createAgyTaskAdapter(agentDefinitions.agy, { driver: agyDriver }), fusionQuota: readAgyAccountQuota, fusion: { acp: fusionAgy },
    lifecycle: { start: agyQueue.start, authorizeQueue: agyQueue.authorize, close() { agyDesktopDriver.runtime.close(); return agyDriver.runtime.close(); } } },
};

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
      task: taskAdapter, driver: binding?.driver ?? null, overview: binding?.overview, fusionQuota: binding?.fusionQuota, fusion: providers || null, lifecycle: binding?.lifecycle });
  }
  return Object.freeze(registry);
}

export const AGENT_REGISTRY = createAgentRegistry(agentDefinitions, bindings);
export const AGENT_LIFECYCLES = Object.freeze(Object.values(AGENT_REGISTRY).flatMap(agent => agent.lifecycle ? [agent.lifecycle] : []));
export const getAgent = app => AGENT_REGISTRY[app];
export const getUiAdapter = app => getAgent(app)?.ui ?? null;
export const getTaskAdapter = app => getAgent(app)?.task ?? null;
export const fusionProviders = createFusionProviderRegistry(AGENT_REGISTRY);
export const getFusionProvider = fusionProviders.get;

function uiProjection(select) {
  const projection = Object.create(null);
  for (const { id, ui } of Object.values(AGENT_REGISTRY))
    if (ui) projection[id] = select(ui);
  return Object.freeze(projection);
}

export const UI_AGENT_REGISTRY = uiProjection(ui => ui);
export const ADAPTERS = uiProjection(ui => ui.adapter);
