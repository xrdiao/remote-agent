import { backgroundCodex, codexDriver, codexOverview, codexTask, codexUi } from './index.mjs';
import { backendCodexUsage } from './ui/account-usage.mjs';
import { codexBackend, readCodexImage } from './app-server/index.mjs';
import { createPhoneConversation } from './phone-conversation.mjs';
import { codexTaskEnvironment, codexRouteReadback, evaluateCodexBackend } from './task/environment.mjs';

const watch = {
  listWindows: () => codexBackend.threads.size ? [
    { id: 'codex:backend', pageId: 'backend', title: 'Codex', app: 'codex', ws: 'codex-backend', kind: 'api' },
  ] : [],
  matches: address => address === 'codex-backend',
  readStates: () => codexBackend.states().filter(row => !codexBackend.phoneControl(row.thread)),
};

export default () => ({ driver: codexDriver, overview: codexOverview, implementation: codexUi,
  chatImages: { scheme: 'codex-file:', read: readCodexImage },
  phoneConversation: createPhoneConversation,
  desktopTask: { environment: codexTaskEnvironment, routingReadback: codexRouteReadback, evaluateBackground: evaluateCodexBackend },
  task: codexTask, discover: codexDriver.runtime.discover,
  fusionQuota: options => backendCodexUsage(undefined, options), fusion: { backend: backgroundCodex },
  lifecycle: { close: () => codexBackend.close(), ready: () => codexBackend.client.ready, watch } });
