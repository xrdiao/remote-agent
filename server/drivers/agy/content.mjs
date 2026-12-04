import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { agyError } from './client.mjs';
import { chatImageReaders } from '../../page/chat-image-sources.mjs';

const { imageSource } = chatImageReaders();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const invalid = () => agyError('definitely_not_applied', 'agy_invalid_attachment');
const bounded = (root, file) => {
  const relative = path.relative(root, file);
  return relative && !path.isAbsolute(relative) && !relative.split(path.sep).includes('..');
};

function image(dataUrl) {
  const [, mimeType, data] = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z\d+/]+={0,2})$/i.exec(imageSource(dataUrl) || '') || [];
  if (!mimeType || data.length > 8 * 1024 * 1024) throw invalid();
  return { type: 'image', mimeType, data };
}

export async function uploadAttachment(file) {
  const type = file.type || file.mime;
  if (typeof type !== 'string' || !type.startsWith('image/') || file.size > 5 * 1024 * 1024) throw invalid();
  const data = await fs.readFile(file.path);
  if (!data.length || data.length !== file.size) throw invalid();
  return image('data:' + type + ';base64,' + data.toString('base64'));
}

export async function prepareContent(ref, text, { attachments = [], file_references = [] } = {}) {
  const content = text?.trim() ? [{ type: 'text', text }] : [];
  if (attachments.length > 4 || file_references.length > 12 || Buffer.byteLength(text || '') > 16000) throw invalid();
  for (const attachment of attachments) content.push(image(attachment));
  for (const relative of file_references) {
    if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..') || /[\x00-\x1f]/.test(relative)) throw invalid();
    const file = await fs.realpath(path.join(ref.projectPath, relative)).catch(() => null);
    if (!file || !bounded(ref.projectPath, file)) throw invalid();
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 128 * 1024) throw invalid();
      const data = Buffer.alloc(stat.size + 1), { bytesRead } = await handle.read(data);
      if (bytesRead > stat.size) throw invalid();
      let text;
      try { text = textDecoder.decode(data.subarray(0, bytesRead)); } catch { throw invalid(); }
      if (text.includes('\0')) throw invalid();
      content.push({ type: 'resource', resource: { uri: pathToFileURL(file).href, mimeType: 'text/plain', text } });
    } finally { await handle.close(); }
  }
  return content;
}

export function historyAttachments(blocks) {
  return blocks.flatMap(block => {
    if (block.type === 'image') return [{ type: 'image', mime_type: block.mimeType }];
    const resource = block.type === 'resource' ? block.resource : block.type === 'resource_link' ? block : undefined;
    if (typeof resource?.uri !== 'string') return [];
    return [{ type: block.type, uri: resource.uri,
      ...(resource.mimeType && { mime_type: resource.mimeType }),
      ...(resource.name && { name: resource.name }) }];
  });
}

export async function fileMentions(root, query) {
  if (typeof query !== 'string' || path.isAbsolute(query) || query.split(/[\\/]/).includes('..')) return [];
  const parent = path.dirname(query), prefix = path.basename(query).toLowerCase();
  const resolved = await fs.realpath(path.join(root, parent)).catch(() => null);
  if (!resolved || resolved !== root && !bounded(root, resolved)) return [];
  const rows = await fs.readdir(resolved, { withFileTypes: true }).catch(() => []);
  return rows.filter(row => row.isFile() && !row.name.startsWith('.') && row.name.toLowerCase().includes(prefix)).slice(0, 40)
    .map(row => { const file = path.join(parent, row.name); return { label: '@' + (/\s/.test(file) ? JSON.stringify(file) : file), path: file, section: 'files' }; });
}
