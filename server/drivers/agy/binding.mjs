import { agyDriver, agyDesktopDriver, agyUi, agyOverview, agyQueue, createAgyTaskAdapter, fusionAgy } from './index.mjs';
import { readAgyAccountQuota } from './quota.mjs';

export default definition => ({ driver: agyDriver, overview: agyOverview, implementation: agyUi,
  discover: agyDriver.runtime.discover, task: createAgyTaskAdapter(definition, { driver: agyDriver }),
  fusionQuota: readAgyAccountQuota, fusion: { acp: fusionAgy },
  lifecycle: { start: agyQueue.start, authorizeQueue: agyQueue.authorize,
    close() { agyDesktopDriver.runtime.close(); return agyDriver.runtime.close(); } } });
