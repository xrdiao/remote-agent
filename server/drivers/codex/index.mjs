export * as codexUi from './ui/index.mjs';
export { backgroundCodex } from './fusion/app-server.mjs';
import { agentDefinitions } from '../../agents/definitions.mjs';
import { createCodexTaskAdapter } from './task/adapter.mjs';
import { createCodexDriver } from './driver.mjs';

const task = createCodexTaskAdapter(agentDefinitions.codex);
export const codexDriver = createCodexDriver(task);
const sendModes = { idle: 'start', now: 'steer', queue: 'queue' };
export const codexTask = {
  ...task,
  async send(binding, args, context) {
    const receipt = await codexDriver.submission.send(binding, { ...args, mode: sendModes[args.when || 'idle'] }, context);
    return receipt.nativeResult;
  },
  async steer(binding, args, context) {
    const receipt = await codexDriver.submission.send(binding, { ...args, mode: 'steer' }, context);
    return receipt.nativeResult;
  },
};
export { createCodexDriver };
export * from './window/index.mjs';
export { CodexWindowProvider } from './fusion/window.mjs';
export * from './app-server/index.mjs';
export { codexOverview } from './overview.mjs';
