import { agentDefinitions, enabledDriverIds, executionAgentIds, taskTransports } from './definitions.mjs';

export function coreDriverCatalogArgs(selection = process.env.RA_DRIVERS) {
  const enabled = new Set(enabledDriverIds(selection));
  const rows = executionAgentIds().map(id => {
    const { task, fusion } = agentDefinitions[id];
    return { id, enabled: enabled.has(id), peerWorker: fusion?.peerWorker === true,
      allowMissingWindow: task.allowMissingWindowForProjection === true,
      routes: taskTransports(task).map(({ transportId, windowId, windowless, otherWindows }) =>
        ({ transportId, windowId, windowless, otherWindows })) };
  });
  return ['--driver-catalog', JSON.stringify(rows)];
}
