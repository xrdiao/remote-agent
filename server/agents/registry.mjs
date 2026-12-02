import { createOpenCodeTaskAdapter } from '../integrations/ra-mcp/task-adapters/opencode.mjs';
import { createCursorTaskAdapter } from '../integrations/ra-mcp/task-adapters/cursor.mjs';
import { createDevinTaskAdapter } from '../integrations/ra-mcp/task-adapters/devin.mjs';
import { defineTaskAdapter } from '../integrations/ra-mcp/task-adapter.mjs';
import { createCodexTaskAdapter } from '../integrations/ra-mcp/task-adapters/codex.mjs';
import { createFusionProviderRegistry, defineFusionProvider } from '../fusion/provider-contract.mjs';
import { NativeAgentProvider } from '../fusion/providers/window.mjs';
import { backgroundCodex } from '../fusion/providers/codex-backend.mjs';
import { fusionOpenCode } from '../fusion/opencode.mjs';
import { fusionClaude } from '../fusion/providers/claude.mjs';
import { agentDefinitions } from './definitions.mjs';
import { EDITORS } from '../config.mjs';
import { listWindows, codexWindows } from '../windows.mjs';
import { openCode } from '../opencode/state.mjs';
import { defineAgentAdapter } from '../apps/adapter.mjs';
import * as cursor from '../apps/cursor.mjs';
import * as devin from '../apps/devin.mjs';
import * as codex from '../apps/codex.mjs';
import * as opencode from '../apps/opencode.mjs';
import * as fusion from '../apps/fusion.mjs';
import * as claude from '../apps/claude.mjs';
import { createClaudeTaskAdapter } from '../integrations/ra-mcp/task-adapters/claude.mjs';

const editor = app => EDITORS.find(item => item.app === app);
const windowProvider = ({ id: app, name, fusion }) =>
  new NativeAgentProvider({ app, name, transport: fusion.routes.window.transport });
const bindings = {
  cursor: { implementation: cursor, task: createCursorTaskAdapter(agentDefinitions.cursor), discover: () => listWindows(null, 'cursor'),
    fusion: { window: windowProvider(agentDefinitions.cursor) } },
  devin: { implementation: devin, task: createDevinTaskAdapter(agentDefinitions.devin), discover: () => listWindows(null, 'devin'),
    fusion: { window: windowProvider(agentDefinitions.devin) } },
  codex: { implementation: codex, task: createCodexTaskAdapter(agentDefinitions.codex), discover: reportErrors => codexWindows(editor('codex').url, reportErrors),
    fusion: { window: windowProvider(agentDefinitions.codex), backend: backgroundCodex } },
  opencode: { implementation: opencode, discover: () => openCode.discover(),
    task: createOpenCodeTaskAdapter(agentDefinitions.opencode), fusion: { api: fusionOpenCode } },
  fusion: { implementation: fusion },
  claude: { implementation: claude, discover: claude.discoverClaude, task: createClaudeTaskAdapter(agentDefinitions.claude),
    fusion: { sdk: fusionClaude } },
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
      task: taskAdapter, fusion: providers || null });
  }
  return Object.freeze(registry);
}

export const AGENT_REGISTRY = createAgentRegistry(agentDefinitions, bindings);
export const getAgent = app => AGENT_REGISTRY[app];
export const allAgentIds = () => Object.keys(AGENT_REGISTRY);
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
