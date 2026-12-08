import { rendererTiming } from '../task-timing.mjs';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isLocalFileReference, codeBlockHtml, elicitationFields, elicitationForm } from '../../lib/shared-rules.mjs';
import { IS_WIN, normPath, windowsFilePath, posixFilePath, localFilePath, pathKey, samePath, localFileUri, uriFilePath } from '../../lib/platform.mjs';
import { chatImageReaders } from './chat-image-sources.mjs';
import { agentDefinitions } from '../agents/definitions.mjs';
import { activeDrivers } from '../config.mjs';

const driverRoot = new URL('../drivers/', import.meta.url);
const drivers = Object.values(agentDefinitions).filter(entry => activeDrivers.has(entry.id) && entry.page);
const shared = [
  [0, "page/common.js"],
  [1, "page/composer-target.js"],
  [6, "page/menus.js"],
  [7, "page/chat-items.js"],
  [11, "page/chat-native-items.js"],
  [14, "page/chat-extract.js"],
  [17, "page/composer.js"],
  [21, "page/agents.js"],
  [24, "page/settings.js"],
  [29, "page/session-actions.js"],
  [32, "page/compatibility.js"],
].map(([order, name]) => [order, new URL('shared/' + name, driverRoot)]);
const own = [
  [18, "controls.js"],
  [33, "exports.js"],
].map(([order, name]) => [order, new URL(name, import.meta.url)]);
const extensions = drivers.flatMap(entry => entry.page.fragments
  .map(([order, name]) => [order, new URL(entry.id + '/' + name, driverRoot)]));
const sources = [...shared, ...own, ...extensions].sort(([a], [b]) => a - b)
  .map(([, url]) => fs.readFileSync(url, 'utf8').trimEnd());
const prelude = drivers.find(entry => entry.page.focusPrelude);
const FOCUS_PRELUDE_SRC = prelude
  ? fs.readFileSync(new URL(prelude.id + '/' + prelude.page.focusPrelude, driverRoot), 'utf8') : '';
const COMPOSER_TARGET_SRC = fs.readFileSync(new URL('shared/page/composer-target.js', driverRoot), 'utf8');
const bindings = await Promise.all(drivers.map(async entry => {
  const { rendererBindings } = await import(new URL(entry.id + '/page-bindings.mjs', driverRoot));
  return rendererBindings;
}));
const rendererBindings = bindings.flatMap(Object.entries).map(([name, value]) =>
  'const ' + name + ' = ' + value.toString() + ';').join('\n');
const rendererProfiles = Object.fromEntries(drivers.map(entry => [entry.id, entry.page.profile]));
export const rendererPrelude = `const rendererProfile = ${JSON.stringify(rendererProfiles)};
const rendererUses = (app, profile) => rendererProfile[app] === profile;
const appForRenderer = profile => Object.keys(rendererProfile).find(app => rendererUses(app, profile));`
  + fs.readFileSync(new URL('shared/page/optional.js', driverRoot), 'utf8');
const SHARED_SRC = `${rendererPrelude}
const IS_WIN = ${IS_WIN};
const taskTiming = ${JSON.stringify(rendererTiming())};
const { imageSource, markdownImageSources, nativeImageSources, generatedImageSources, mergeImageSources, isImageTool } = (${chatImageReaders.toString()})();
${rendererBindings}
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
const elicitationFields = ${elicitationFields.toString()};
const RemoteAgentRules = { isLocalFileReference: ${isLocalFileReference.toString()}, codeBlockHtml: ${codeBlockHtml.toString()}, elicitationFields, elicitationForm: ${elicitationForm.toString()} };`;
const PAGE_FACTORY = '((remoteContext = null) => {\n' + SHARED_SRC + '\n' + sources.join('\n') + '\n})';
const PAGE_SRC = PAGE_FACTORY + '()';
const PAGE_VERSION = createHash('sha256').update(PAGE_FACTORY).digest('hex');
const helpersCall = (call, context = null) => `${context ? PAGE_SRC.slice(0, -2) + '(' + JSON.stringify(context) + ')' : PAGE_SRC}.${call}`;
export { PAGE_SRC, PAGE_FACTORY, PAGE_VERSION, helpersCall, FOCUS_PRELUDE_SRC, COMPOSER_TARGET_SRC };
