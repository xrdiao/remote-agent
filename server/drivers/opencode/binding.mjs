import { createOpenCodeTaskAdapter, fusionOpenCode, openCodeOverview, openCodeDriver, openCodeBinding, openCodeUi } from './index.mjs';
import { readOpenCodeQuota } from './quota.mjs';

export default definition => ({ driver: openCodeDriver, overview: openCodeOverview, implementation: openCodeUi,
  discover: report => openCodeDriver.runtime.discover(report), task: createOpenCodeTaskAdapter(definition),
  chatgpt: { driver: openCodeDriver, bind: openCodeBinding },
  peerNative: () => import('./peer.mjs'),
  fusionQuota: readOpenCodeQuota, fusion: { api: fusionOpenCode },
  lifecycle: { close: () => openCodeDriver.runtime.close(), ready: () => openCodeDriver.runtime.isConnected() } });
