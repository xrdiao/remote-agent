import { cursorWindow, cursorSource } from './window.mjs';
import { discoverCursorWindows } from './discovery.mjs';
import { cursorDriver, cursorLifecycle, cursorOverview, cursorTask, cursorUi, fusionGrok } from './index.mjs';
import { readGrokQuota } from './acp/quota.mjs';
import { cursorImageAssetDir } from './image-sources.mjs';
import { prepareCursorNativeQuestion, prepareCursorNativePermission } from './task-native.mjs';

export default () => ({ driver: cursorDriver, overview: cursorOverview, implementation: cursorUi,
  windowPolicy: cursorWindow, windowSource: (windows, _refresh, ...args) => cursorSource(windows, ...args),
  chatImages: { assetDir: cursorImageAssetDir,
    usesAssetDir: (item, source) => item.k === 'tool' && source === item.cursorGeneratedImage
      || item.k === 'assistant' && item.cursorMarkdownImages?.includes(source) },
  desktopTask: { prepareQuestion: prepareCursorNativeQuestion, preparePermission: prepareCursorNativePermission },
  discoverDesktop: discoverCursorWindows, task: cursorTask, discover: cursorDriver.runtime.discover, fusionQuota: readGrokQuota,
  fusion: { acp: fusionGrok }, lifecycle: cursorLifecycle });
