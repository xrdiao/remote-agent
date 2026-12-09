import { acpTurnIds as turnIds, createAcpDriver, rejectAcpOperation as unsupportedAcp } from '../../shared/acp-driver.mjs';
import { devinAcp } from './state.mjs';

export { turnIds, unsupportedAcp };

export function createDevinAcpDriver(runtime = devinAcp) {
  return createAcpDriver(runtime, {
    create: (binding, { beforeCreate, mcpServers }) => runtime.create(binding, beforeCreate, mcpServers),
    async manageSession(binding, { action, title, authorize }) {
      if (action === 'actions') {
        const row = await runtime.exact(binding);
        if (row.busy || row.waiting || runtime.active.has(binding.threadId) || runtime.locks.has(binding.threadId)) return { actions: [] };
        if (runtime.releasePending.has(binding.threadId)) return { actions: ['close'] };
        if (row.held || row.archived) return { actions: [] };
        return { actions: ['rename', ...(runtime.supportsArchive(runtime.client) ? ['archive'] : []), 'close'] };
      }
      if (!['rename', 'archive', 'close'].includes(action)) return unsupportedAcp();
      return runtime.changeSession(binding, action, title, authorize);
    },
    unaccepted: turn => ({ outcome: 'unknown', reason: turn.reason || 'native_submit_unconfirmed' }),
  });
}

export const devinAcpDriver = createDevinAcpDriver();
