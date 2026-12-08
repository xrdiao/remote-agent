import { agentDefinitions } from '../../agents/definitions.mjs';
import { createNativeTaskDriver } from '../shared/native-task-driver.mjs';
import { createDevinBackendTask } from './acp/task.mjs';
import { devinAcp } from './acp/state.mjs';
import { devinAcpQueue } from './acp/queue.mjs';

import { adapter } from './ui.mjs';

export * as devinUi from './ui.mjs';

const definition = agentDefinitions.devin;
const discover = report => adapter.discoverAdditionalWindows(report);
export const { driver: devinDriver, task: devinTask } = createNativeTaskDriver(definition, createDevinBackendTask(definition), discover);
export const devinLifecycle = { start: devinAcpQueue.start, authorizeQueue: devinAcpQueue.authorize, close: () => devinAcp.close() };
export { fusionDevinAcp } from './fusion-acp.mjs';
export { devinOverview } from './overview.mjs';
