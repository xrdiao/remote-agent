import { agentDefinitions } from '../../agents/definitions.mjs';
import { createDesktopDriver } from '../shared/desktop-driver.mjs';
import { createDevinTaskAdapter } from './task.mjs';
import { withDevinAcpTask } from './acp/task.mjs';
import { devinAcp } from './acp/state.mjs';
import { devinAcpQueue } from './acp/queue.mjs';

export * as devinUi from './ui.mjs';

const definition = agentDefinitions.devin;
const discover = async () => (await import('../../windows.mjs')).listWindows(null, definition.id);
export const { driver: devinDriver, task: devinTask } = createDesktopDriver(definition, withDevinAcpTask(definition, createDevinTaskAdapter(definition)), discover);
export const devinLifecycle = { start: devinAcpQueue.start, authorizeQueue: devinAcpQueue.authorize, close: () => devinAcp.close() };
export { DevinWindowProvider } from './fusion.mjs';
export { devinOverview } from './overview.mjs';
