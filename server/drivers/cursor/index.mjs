import { agentDefinitions } from '../../agents/definitions.mjs';
import { createDesktopDriver } from '../shared/desktop-driver.mjs';
import { createCursorTaskAdapter } from './task.mjs';

export * as cursorUi from './ui.mjs';

const definition = agentDefinitions.cursor;
const discover = async () => (await import('../../windows.mjs')).listWindows(null, definition.id);
export const { driver: cursorDriver, task: cursorTask } = createDesktopDriver(definition, createCursorTaskAdapter(definition), discover);
export { CursorWindowProvider } from './fusion.mjs';
export { cursorOverview } from './overview.mjs';
