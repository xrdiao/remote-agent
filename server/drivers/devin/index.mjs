import { agentDefinitions } from '../../agents/definitions.mjs';
import { createDesktopDriver } from '../shared/desktop-driver.mjs';
import { createDevinTaskAdapter } from './task.mjs';

export * as devinUi from './ui.mjs';

const definition = agentDefinitions.devin;
const discover = async () => (await import('../../windows.mjs')).listWindows(null, definition.id);
export const { driver: devinDriver, task: devinTask } = createDesktopDriver(definition, createDevinTaskAdapter(definition), discover);
export { DevinWindowProvider } from './fusion.mjs';
export { devinOverview } from './overview.mjs';
