import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from '../lib/auth.mjs';
import { Cdp } from './cdp.mjs';
import { helpersCall } from './page/build.mjs';
import { localFilePath } from '../lib/platform.mjs';
import { readFile } from '../lib/files.mjs';
import { previewImageTypes } from '../lib/shared-rules.mjs';
import { readCodexImage } from './drivers/codex/app-server/index.mjs';
import { chatImageReaders, cursorImageAssetDir } from './page/chat-image-sources.mjs';

const directory = path.join(DATA_DIR, 'chat-images');
const reading = new Map();
const { imageSource } = chatImageReaders();
const fileTypes = new Set(Object.values(previewImageTypes));

function imageToken(key, suffix, contents) {
  const id = crypto.createHash('sha256').update(key).digest('hex') + '.' + suffix;
  const file = path.join(directory, id);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, contents, { mode: 0o600 });
  }
  return 'chat-image:' + id;
}

function underRoot(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function realPath(value) {
  try { return fs.realpathSync(value); } catch { return ''; }
}

function localImageReference(source, root, native, cursorAssets) {
  if (/^[a-z][a-z\d.+-]*:/i.test(source) && !/^(?:file:\/\/|[a-z]:[\\/])/i.test(source)) return null;
  if (/^~|[\x00-\x1f]/.test(source)) return null;
  let file, decoded;
  try {
    file = localFilePath(source);
    // File URLs have already been decoded by the platform converter.
    if (!/^file:\/\//i.test(source)) decoded = localFilePath(decodeURIComponent(source));
  } catch { if (!file) return null; }
  if (!root && !path.isAbsolute(file)) return null;
  const absolute = path.isAbsolute(file);
  for (const value of new Set([file, decoded].filter(Boolean))) {
    if (path.isAbsolute(value) !== absolute) continue;
    const target = absolute ? path.normalize(value) : path.resolve(root, value);
    if (!absolute && !underRoot(root, target)) continue;
    if (!Object.hasOwn(previewImageTypes, path.extname(target).toLowerCase())) continue;
    const actual = realPath(target);
    if (!actual || !fs.statSync(actual, { throwIfNoEntry: false })?.isFile()) continue;
    const openPath = value !== file ? value : '';
    if (root && underRoot(root, actual)) return { record: { source: target, root }, key: actual, openPath };
    if (cursorAssets && absolute && underRoot(cursorAssets, target) && underRoot(cursorAssets, actual)
        && realPath(cursorAssets) === cursorAssets)
      return { record: { source: target, root: cursorAssets }, key: actual, openPath };
    // An absolute source already visible to the adapter keeps its original local behavior.
    if (absolute && native) return { record: { source: target }, key: actual, openPath };
  }
  return null;
}

function dataReference(source, localFile = false) {
  const validated = localFile ? source : imageSource(source);
  const data = /^data:(image\/([a-z0-9.+-]+));base64,([a-z\d+/]+={0,2})$/i.exec(validated);
  if (!data || localFile && !fileTypes.has(data[1])) return null;
  return imageToken(validated, data[2], Buffer.from(data[3], 'base64'));
}

function imageReference(source, { root = '', wsUrl = '', host = '' } = {}, native = false, cursorAsset = false) {
  if (/^chat-image:[a-f0-9]{64}\.[a-z0-9.+-]+$/i.test(source)) return { ref: source };
  if (/^data:/i.test(source)) {
    const ref = dataReference(source);
    return ref ? { ref } : null;
  }
  if (/^https?:\/\//i.test(source)) return { ref: source };
  if (native && (source.startsWith('codex-file:') || (wsUrl && /^(?:blob:|codex-image:)/i.test(source)))) {
    const renderer = source.startsWith('codex-file:') ? '' : wsUrl;
    return { ref: imageToken(renderer + '\n' + source, 'source', JSON.stringify({ wsUrl: renderer, source })) };
  }
  if (host) return null;
  const cursorAssets = cursorAsset && root ? cursorImageAssetDir(root, os.homedir()) : '';
  const local = localImageReference(source, root, native && !cursorAsset, cursorAssets);
  if (!local) return null;
  const { key, record, openPath } = local;
  return { ref: imageToken((record.root || '') + '\n' + key, 'source', JSON.stringify(record)), openPath };
}

export function chatForWire(chat, { root = '', wsUrl = '', host = '', childRoots = null } = {}) {
  const local = host || !path.isAbsolute(root) ? '' : realPath(root);
  const itemsForWire = (items, context) => items.map(({ imageSources, cursorGeneratedImage, cursorMarkdownImages, ...item }) => {
    if (item.children?.length) item.children = item.children.map(child => {
      const childRoot = childRoots?.get(child.id)?.imageRoot || '';
      const childContext = { ...context, root: path.isAbsolute(childRoot) ? realPath(childRoot) : '' };
      return { ...child, items: itemsForWire(child.items || [], childContext) };
    });
    if (!item.images?.length) return item;
    // Items from existing adapters without a provenance list are native attachments.
    const native = imageSources && new Set(imageSources);
    const mapped = [...new Set(item.images)].filter(source => typeof source === 'string')
      .map(source => [source, imageReference(source, context, !native || native.has(source),
        item.k === 'tool' && item.src === 'cursor' && source === cursorGeneratedImage
          || item.k === 'assistant' && cursorMarkdownImages?.includes(source))]).filter(([, image]) => image);
    const refs = mapped.filter(([source, { ref }]) => source !== ref && (
      item.t?.includes(source) || item.h?.includes(source)
      || !/^(?:data:|blob:|codex-(?:file|image):)/i.test(source) && (item.bodyFormat === 'markdown' || item.h?.includes('data-chat-image-ref'))
    ));
    item.images = [...new Set(mapped.map(([, { ref }]) => ref))];
    if (refs.length) item.imageRefs = Object.fromEntries(refs.map(([source, { ref }]) => [source, ref]));
    const openedPaths = refs.filter(([, { openPath }]) => openPath);
    if (openedPaths.length) item.imagePaths = Object.fromEntries(openedPaths.map(([source, { openPath }]) => [source, openPath]));
    return item;
  });
  return { ...chat, items: itemsForWire(chat.items, { root: local, wsUrl, host }) };
}

export async function readChatImage(id) {
  if (!/^[a-f0-9]{64}\.[a-z0-9.+-]+$/i.test(id)) return null;
  const file = path.join(directory, id);
  if (id.endsWith('.source') && fs.existsSync(file)) {
    const source = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (source.image) return readChatImage(source.image);
    if (!reading.has(id)) reading.set(id, (async () => {
      let cdp;
      try {
        const filePath = localFilePath(source.source);
        let data, localFile = false;
        if (source.source.startsWith('codex-file:')) {
          data = await readCodexImage(source.source.slice('codex-file:'.length));
        } else if (filePath && path.isAbsolute(filePath)) {
          const actual = source.root ? await fs.promises.realpath(filePath) : filePath;
          if (source.root && !underRoot(source.root, actual)) throw new Error('图片不在原会话项目内');
          const stat = await fs.promises.stat(actual);
          if (!stat.isFile()) throw new Error('文件不是图片');
          data = (await readFile(actual, stat.size)).image;
          if (!data) throw new Error('文件不是图片');
          localFile = true;
        } else {
          cdp = new Cdp(source.wsUrl);
          await cdp.connect();
          data = await cdp.evaluate(helpersCall(`codexImage(${JSON.stringify(source.source)})`), { timeout: 60000 });
        }
        const reference = data && dataReference(data, localFile);
        if (!reference) throw new Error('图片读取失败');
        const image = reference.slice('chat-image:'.length);
        fs.writeFileSync(file, JSON.stringify({ image }), { mode: 0o600 });
        return readChatImage(image);
      } finally { cdp?.close(); }
    })().finally(() => reading.delete(id)));
    return reading.get(id);
  }
  return fs.existsSync(file) ? { file, type: 'image/' + id.slice(65) } : null;
}
