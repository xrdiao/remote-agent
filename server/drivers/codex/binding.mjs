import { backgroundCodex, codexDriver, codexOverview, codexTask, codexUi } from './index.mjs';
import { backendCodexUsage } from './ui/account-usage.mjs';
import { codexBackend } from './app-server/index.mjs';

const watch = {
  listWindows: () => codexBackend.threads.size ? [
    { id: 'codex:backend', pageId: 'backend', title: 'Codex', app: 'codex', ws: 'codex-backend', kind: 'api' },
  ] : [],
  matches: address => address === 'codex-backend',
  readStates: () => codexBackend.states().filter(row => !codexBackend.phoneControl(row.thread)),
};

export default () => ({ driver: codexDriver, overview: codexOverview, implementation: codexUi,
  task: codexTask, discover: codexDriver.runtime.discover,
  fusionQuota: options => backendCodexUsage(undefined, options), fusion: { backend: backgroundCodex },
  lifecycle: { close: () => codexBackend.close(), ready: () => codexBackend.client.ready, watch } });
