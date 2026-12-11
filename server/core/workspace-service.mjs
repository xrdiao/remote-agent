import { digestId, operationId, RaCoreError } from './workspace-contract.mjs';
import { activationView, operationView } from './workspace-journal.mjs';

export function createRaCoreService({ journal, origins, nodes, now = Date.now }) {
  return {
    async snapshot(device, originId) {
      const activations = originId === null ? [] : await journal.activations(device, originId);
      if (originId !== null && !activations.length) origins.require(device, originId);
      return { version: 1, nodes: nodes.list(device), origins: origins.list(device),
        activations: activations.map(row => {
          const view = activationView(row, now());
          return view.state === 'active' ? { ...view, state: 'stale' } : view;
        }) };
    },
    async work(device, originId, id) {
      if (!digestId(originId) || id !== null && !operationId(id)) throw new RaCoreError(400, 'invalid_work_query');
      const rows = await journal.work(device, originId, id);
      if (!rows.length && !(await journal.activations(device, originId)).length
        && !(id && (await journal.work(device, originId, null)).length)) origins.require(device, originId);
      return rows.map(operationView);
    },
  };
}
