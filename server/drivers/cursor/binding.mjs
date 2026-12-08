import { cursorWindow, cursorSource } from './window.mjs';
import { discoverCursorWindows } from './discovery.mjs';
import { cursorDriver, cursorLifecycle, cursorOverview, cursorTask, cursorUi, fusionGrok } from './index.mjs';
import { readGrokQuota } from './acp/quota.mjs';

export default () => ({ driver: cursorDriver, overview: cursorOverview, implementation: cursorUi,
  windowPolicy: cursorWindow, windowSource: (windows, _refresh, ...args) => cursorSource(windows, ...args),
  discoverDesktop: discoverCursorWindows, task: cursorTask, discover: cursorDriver.runtime.discover, fusionQuota: readGrokQuota,
  fusion: { acp: fusionGrok }, lifecycle: cursorLifecycle });
