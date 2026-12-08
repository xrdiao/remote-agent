import { devinWindow, devinSource } from './window.mjs';
import { discoverDevinWindows } from './discovery.mjs';
import { devinDriver, devinLifecycle, devinOverview, devinTask, devinUi, fusionDevinAcp } from './index.mjs';
import { readDevinAcpQuota } from './quota.mjs';
import { setDevinAcpModel } from './model-settings.mjs';

export default () => ({ driver: devinDriver, overview: devinOverview, implementation: devinUi,
  windowPolicy: devinWindow, windowSource: devinSource,
  desktopTask: { settings: { model: setDevinAcpModel } },
  discoverDesktop: discoverDevinWindows, task: devinTask, discover: devinDriver.runtime.discover, fusionQuota: readDevinAcpQuota,
  fusion: { backend: fusionDevinAcp }, lifecycle: devinLifecycle });
