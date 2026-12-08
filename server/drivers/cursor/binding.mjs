import { cursorDriver, cursorLifecycle, cursorOverview, cursorTask, cursorUi, fusionGrok } from './index.mjs';
import { readGrokQuota } from './acp/quota.mjs';
import { cursorImageAssetDir } from './image-sources.mjs';

export default () => ({ driver: cursorDriver, overview: cursorOverview, implementation: cursorUi,
  chatImages: { assetDir: cursorImageAssetDir,
    usesAssetDir: (item, source) => item.k === 'tool' && source === item.cursorGeneratedImage
      || item.k === 'assistant' && item.cursorMarkdownImages?.includes(source) },
  task: cursorTask, discover: cursorDriver.runtime.discover, fusionQuota: readGrokQuota,
  fusion: { acp: fusionGrok }, lifecycle: cursorLifecycle });
