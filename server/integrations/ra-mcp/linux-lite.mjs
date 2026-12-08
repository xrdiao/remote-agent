import { computerId, computerName } from '../../../lib/auth.mjs';
import { hostToolSurface, dispatchCompact } from './compact.mjs';
import { readPairedCluster } from './cluster-overview.mjs';
import { readHardware } from './host-hardware.mjs';
import { checkHostTool, executeHostTool, hostActions, readHostOperation } from '../../core/mcp.mjs';
import { getValidDevice } from '../../core/receipts.mjs';
import { definitions } from './schemas.mjs';
import { dispatchHubFrame, hubToolsCapabilities } from './hub-adapter.mjs';
import { runShortCommand } from '../../terminal/short-command.mjs';

const resourceActions = new Set(['get_host_resources', 'list_cluster_overview']);
const actions = new Set([...hostActions, ...resourceActions, 'operation_status', 'describe']);
const toolsByName = new Map(definitions.filter(def => actions.has(def.name))
  .map(def => [def.name, def]));

export const linuxLiteToolSurface = hostToolSurface(actions);
const forwardedTools = hostToolSurface(actions, true);
export const linuxLiteHubCapabilities = hubToolsCapabilities(forwardedTools);

export function createLinuxLiteDispatch(shutdown) {
  const identity = () => ({ computer_id: computerId(), name: computerName() });
  const getResources = async (_device, { detail = false } = {}) => ({
    ...identity(), hardware: await readHardware(), observed_at: Date.now(),
    agents: [], sessions: { active: 0, waiting: 0, source: 'linux_lite', partial: false },
    ...(detail && { models: [], skills: [] }),
  });
  const runCommand = ({ signal, ...args }) => runShortCommand('/bin/bash', { ...process.env, TERM: 'xterm-256color' }, {
    ...args, signal: signal ? AbortSignal.any([shutdown, signal]) : shutdown,
  });
  async function runTool(device, scope, name, args, options) {
    const def = toolsByName.get(name);
    if (!def) throw Error('tool_not_found');
    checkHostTool(device, scope, def, args);
    options?.signal?.throwIfAborted();
    if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
    let result;
    if (name === 'operation_status') result = await readHostOperation(device, args, options);
    else if (name === 'get_host_resources') result = await getResources(device, args);
    else if (name === 'list_cluster_overview') result = {
      nodes: await readPairedCluster(device, { ...identity(), local: true, online: true }, getResources, { ...options, detail: args.detail }),
    };
    else return executeHostTool(device, name, args, options, runCommand);
    getValidDevice(device.id);
    if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
    return result;
  }
  const loadTools = () => ({ runTool });
  return {
    mcp: (access, name, envelope, options) => dispatchCompact(access, name, envelope,
      { ...options, loadTools, allowAction: action => actions.has(action) }),
    peer: (frame, options) => dispatchHubFrame(frame, { ...options, loadTools, describedTools: forwardedTools }),
  };
}
