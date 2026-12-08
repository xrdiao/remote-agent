import { acpTurnIds as grokTurnIds, createAcpDriver, rejectAcpOperation as unsupportedGrok } from '../../shared/acp-driver.mjs';
import { grokAcp } from './state.mjs';

export { grokTurnIds, unsupportedGrok };

export function createGrokDriver(runtime = grokAcp) {
  return createAcpDriver(runtime, {
    readHistory: (binding, options) => runtime.history(binding, options),
    create: (binding, { beforeCreate, mcpServers }) => runtime.create(binding, beforeCreate, mcpServers),
    async manageSession(binding, { action, authorize }) {
      if (action === 'close') return runtime.closeSession(binding, authorize);
      if (action !== 'actions') unsupportedGrok();
      await runtime.exact(binding);
      return { actions: ['close'], closeSupported: true, archiveSupported: false };
    },
    unaccepted: turn => ({ outcome: turn.state === 'failed' ? 'not_submitted' : 'unknown',
      reason: turn.reason || 'grok_acp_receipt_timeout' }),
  });
}

export const grokDriver = createGrokDriver();
