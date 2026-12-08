import { agentDefinitions } from '../../agents/definitions.mjs';
import { createNativeTaskDriver } from '../shared/native-task-driver.mjs';
import { createGrokBackendTask } from './acp/task.mjs';
import { grokAcp } from './acp/state.mjs';
import { grokQueue } from './acp/queue.mjs';

import { adapter } from './ui.mjs';

export * as cursorUi from './ui.mjs';

const definition = agentDefinitions.cursor;
const discover = report => adapter.discoverAdditionalWindows(report);
export const { driver: cursorDriver, task: cursorTask } = createNativeTaskDriver(definition, createGrokBackendTask(definition), discover);
export const cursorLifecycle = { start: grokQueue.start, authorizeQueue: grokQueue.authorize, close: () => grokAcp.close() };
export { fusionGrok } from './acp/fusion.mjs';
export { cursorOverview } from './overview.mjs';
