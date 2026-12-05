import { agentDefinitions } from '../../agents/definitions.mjs';
import { createDesktopDriver } from '../shared/desktop-driver.mjs';
import { createCursorTaskAdapter } from './task.mjs';
import { withGrokTask } from './acp/task.mjs';
import { grokAcp } from './acp/state.mjs';
import { grokQueue } from './acp/queue.mjs';

export * as cursorUi from './ui.mjs';

const definition = agentDefinitions.cursor;
const discover = async () => (await import('../../windows.mjs')).listWindows(null, definition.id);
export const { driver: cursorDriver, task: cursorTask } = createDesktopDriver(definition, withGrokTask(definition, createCursorTaskAdapter(definition)), discover);
export const cursorLifecycle = { start: grokQueue.start, authorizeQueue: grokQueue.authorize, close: () => grokAcp.close() };
export { CursorWindowProvider } from './fusion.mjs';
export { cursorOverview } from './overview.mjs';
