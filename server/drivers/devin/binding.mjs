import { devinWindow, devinSource } from './window.mjs';
import { discoverDevinWindows } from './discovery.mjs';
import { devinDriver, devinLifecycle, devinOverview, devinTask, devinUi, fusionDevinAcp } from './index.mjs';
import { readDevinAcpQuota } from './quota.mjs';

export default () => ({ driver: devinDriver, overview: devinOverview, implementation: devinUi,
  windowPolicy: devinWindow, windowSource: devinSource,
  discoverDesktop: discoverDevinWindows, task: devinTask, discover: devinDriver.runtime.discover, fusionQuota: readDevinAcpQuota,
  fusion: { backend: fusionDevinAcp }, lifecycle: devinLifecycle });
