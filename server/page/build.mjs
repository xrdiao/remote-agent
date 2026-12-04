import { rendererTiming } from '../task-timing.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { isLocalFileReference, codeBlockHtml, elicitationFields } from '../../lib/shared-rules.mjs';
import { codexFileDiff } from '../../lib/codex-diff.mjs';
import { codexInputKey } from '../../lib/codex-input.mjs';
import { IS_WIN, normPath, windowsFilePath, posixFilePath, localFilePath, pathKey, samePath, localFileUri, uriFilePath } from '../../lib/platform.mjs';
import { chatImageReaders, cursorGeneratedImagePath } from './chat-image-sources.mjs';
import { matchesDevinNativePrompt } from '../integrations/ra-mcp/devin-receipt.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
// The transcript fragments share one closure and retain their declaration order.
const CHAT_FRAGMENTS = [
  '../drivers/shared/page/chat-items.js', '../drivers/codex/window/page/chat-codex-dispatch.js', '../drivers/codex/window/page/chat-codex-history.js', '../drivers/devin/page/chat-devin-transcript.js',
  '../drivers/cursor/page/chat-cursor-times.js', '../drivers/codex/window/page/chat-codex-status.js', '../drivers/cursor/page/chat-native-items.js', '../drivers/shared/page/chat-native-items.js', '../drivers/cursor/page/chat-extract.js', '../drivers/devin/page/chat-extract.js', '../drivers/shared/page/chat-extract.js',
];
const FRAGMENTS = [
  '../drivers/shared/page/common.js', '../drivers/shared/page/composer-target.js', '../drivers/devin/page/devin-composer.js', '../drivers/devin/page/devin.js', '../drivers/codex/window/page/model-settings.js', '../drivers/cursor/page/menus.js', '../drivers/devin/page/menus.js', '../drivers/shared/page/menus.js', CHAT_FRAGMENTS, '../drivers/cursor/page/composer.js', '../drivers/devin/page/composer.js', '../drivers/shared/page/composer.js', 'controls.js',
  '../drivers/cursor/page/agents.js', '../drivers/devin/page/agents.js', '../drivers/shared/page/agents.js', 'terminal.js', '../drivers/cursor/page/settings.js', '../drivers/devin/page/settings.js', '../drivers/codex/window/page/settings.js', '../drivers/shared/page/settings.js', 'terminal-dump.js', '../drivers/codex/window/page/codex.js', '../drivers/codex/window/page/fusion-tools.js', '../drivers/cursor/page/fusion-tools.js', '../drivers/devin/page/fusion-tools.js', '../drivers/shared/page/fusion-tools.js', '../drivers/codex/window/page/session-actions.js', '../drivers/cursor/page/session-actions.js', '../drivers/devin/page/session-actions.js', '../drivers/shared/page/session-actions.js', '../drivers/cursor/page/compatibility.js', '../drivers/devin/page/compatibility.js', '../drivers/codex/window/page/compatibility.js', '../drivers/shared/page/compatibility.js', 'exports.js',
];
const readFragment = file => fs.readFileSync(path.join(DIR, file), 'utf8');
const sources = FRAGMENTS.map(fragment =>
  (Array.isArray(fragment) ? fragment.map(readFragment).join('') : readFragment(fragment)).replace(/\s+$/, ''));
const SHARED_SRC = `const IS_WIN = ${IS_WIN};
const taskTiming = ${JSON.stringify(rendererTiming())};
const { imageSource, markdownImageSources, nativeImageSources, generatedImageSources, mergeImageSources, isImageTool } = (${chatImageReaders.toString()})();
const cursorGeneratedImagePath = ${cursorGeneratedImagePath.toString()};
const codexFileDiff = ${codexFileDiff.toString()};
const codexInputKey = ${codexInputKey.toString()};
const devinNativePromptMatches = ${matchesDevinNativePrompt.toString()};
const normPath = ${normPath.toString()};
const fileURLToPath = value => {
  const uri = new URL(value);
  if (uri.hostname) throw new TypeError('File URL host must be localhost or empty on POSIX');
  if (/%2f/i.test(uri.pathname)) throw new TypeError('File URL path must not include encoded / characters');
  return decodeURIComponent(uri.pathname);
};
const windowsFilePath = ${windowsFilePath.toString()};
const posixFilePath = ${posixFilePath.toString()};
const localFilePath = ${localFilePath.toString()};
const pathKey = ${pathKey.toString()};
const samePath = ${samePath.toString()};
const localFileUri = ${localFileUri.toString()};
const uriFilePath = ${uriFilePath.toString()};
const RemoteAgentRules = { isLocalFileReference: ${isLocalFileReference.toString()}, codeBlockHtml: ${codeBlockHtml.toString()}, elicitationFields: ${elicitationFields.toString()} };`;
const DEVIN_COMPOSER_SRC = sources[FRAGMENTS.indexOf('../drivers/devin/page/devin-composer.js')];
const COMPOSER_TARGET_SRC = sources[FRAGMENTS.indexOf('../drivers/shared/page/composer-target.js')];
const PAGE_FACTORY = '((remoteContext = null) => {\n' + SHARED_SRC + '\n' + sources.join('\n') + '\n})';
const PAGE_SRC = PAGE_FACTORY + '()';
const PAGE_VERSION = createHash('sha256').update(PAGE_FACTORY).digest('hex');
const helpersCall = (call, context = null) => `${context ? PAGE_SRC.slice(0, -2) + '(' + JSON.stringify(context) + ')' : PAGE_SRC}.${call}`;
export { PAGE_SRC, PAGE_FACTORY, PAGE_VERSION, helpersCall, DEVIN_COMPOSER_SRC, COMPOSER_TARGET_SRC };
