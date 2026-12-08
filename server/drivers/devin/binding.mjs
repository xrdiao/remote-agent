import { devinDriver, devinLifecycle, devinOverview, devinTask, devinUi, fusionDevinAcp } from './index.mjs';
import { readDevinAcpQuota } from './quota.mjs';

export default () => ({ driver: devinDriver, overview: devinOverview, implementation: devinUi,
  task: devinTask, discover: devinDriver.runtime.discover, fusionQuota: readDevinAcpQuota,
  fusion: { backend: fusionDevinAcp }, lifecycle: devinLifecycle });
