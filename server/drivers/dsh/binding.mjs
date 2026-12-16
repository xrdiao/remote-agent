import { dshDriver, dshOverview, dshQueue, dshUi, createDshTaskAdapter } from './index.mjs';

export default definition => ({ driver: dshDriver, overview: dshOverview, implementation: dshUi,
  discover: dshDriver.runtime.discover, task: createDshTaskAdapter(definition, { driver: dshDriver }),
  lifecycle: { start: dshQueue.start, authorizeQueue: dshQueue.authorize,
    close: () => dshDriver.runtime.close() } });
