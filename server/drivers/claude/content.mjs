import fs from 'node:fs/promises';
import path from 'node:path';
import { chatImageReaders } from '../../page/chat-image-sources.mjs';
import { driverAttachment } from '../../../lib/driver-attachment.mjs';
import { TaskAdapterError } from '../../agent/task-adapter.mjs';

const { imageSource } = chatImageReaders();
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function imageBlock(value) {
  const [, media_type, data] = /^data:([^;]+);base64,(.*)$/.exec(imageSource(value)) || [];
  if (!imageTypes.has(media_type)) throw new TaskAdapterError('definitely_not_applied', 'invalid_claude_image');
  return { type: 'image', source: { type: 'base64', media_type, data } };
}

export async function claudeUploadBlock(file) {
  if (path.extname(file.name).toLowerCase() === '.pdf') {
    // Callers supply a completed upload owned by the current device and view.
    const bytes = await fs.readFile(file.path);
    if (bytes.length !== file.size || bytes.length > 20 * 1024 * 1024
        || !/^%PDF-(?:1\.\d|2\.0)[\r\n]/.test(bytes.subarray(0, 12).toString('ascii')))
      throw Error(`${file.name} 不是有效的 PDF 上传`);
    return { type: 'document', title: file.name,
      source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } };
  }
  const part = await driverAttachment(file, null, 'Claude');
  if (part.mime?.startsWith('image/')) {
    try { return imageBlock(part.url); }
    catch (cause) { throw Error(`${file.name} 不是有效的 PNG、JPEG、GIF 或 WebP 图片`, { cause }); }
  }
  return { type: 'text', text: Buffer.from(part.url.split(',', 2)[1], 'base64').toString('utf8') };
}

export async function claudeMcpContent(binding, prompt, { attachments = [], file_references = [] }) {
  if (!attachments.length && !file_references.length) return undefined;
  const content = prompt.trim() ? [{ type: 'text', text: prompt }] : [];
  if (attachments.length > 4 || attachments.reduce((bytes, value) => bytes + value.length, 0) > 256000)
    throw new TaskAdapterError('definitely_not_applied', 'invalid_claude_image');
  for (const value of attachments) {
    const plain = /^data:text\/plain;base64,([a-z\d+/]+={0,2})$/i.exec(value);
    if (!plain) { content.push(imageBlock(value)); continue; }
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(plain[1], 'base64'));
      if (!decoded.trim() || decoded.includes('\0')) throw Error('invalid text');
      content.push({ type: 'document', source: { type: 'text', media_type: 'text/plain', data: decoded } });
    } catch { throw new TaskAdapterError('definitely_not_applied', 'invalid_claude_attachment'); }
  }
  for (const ref of file_references) {
    const invalid = () => new TaskAdapterError('definitely_not_applied', 'invalid_claude_project_reference');
    if (!ref || path.isAbsolute(ref) || /^[a-z][\w+.-]*:/i.test(ref) || /[\x00-\x1f]/.test(ref)
        || ref.split(/[\\/]/).includes('..')) throw invalid();
    const root = binding.projectPath;
    const file = await fs.realpath(path.join(root, ref)).catch(() => '');
    const relative = file && path.relative(root, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
        || !(await fs.stat(file).catch(() => null))?.isFile()) throw invalid();
    // Interpret the reference through the native tool/approval path.
    content.push({ type: 'text', text: 'Project file reference: ' + JSON.stringify(relative) });
  }
  return content;
}
