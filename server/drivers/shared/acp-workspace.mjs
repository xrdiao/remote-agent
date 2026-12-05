import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { samePath } from '../../../lib/platform.mjs';
import { resolveLocal } from '../../../lib/files.mjs';
import { SourceRef, projectWritablePath } from '../../session/source-ref.mjs';

const git = promisify(execFile);
const mime = /^image\/(?:png|jpeg|webp|gif)$/;
const maxImageSize = 5 * 1024 * 1024;
const filePath = value => typeof value === 'string' && value && !path.isAbsolute(value)
  && !/^(?:[~\\/]|[a-z][\w+.-]*:)/i.test(value) && !value.split(/[\\/]/).includes('..') && !/[\x00-\x1f]/.test(value);
const gitRead = async (cwd, ...args) =>
  (await git('git', args, { cwd, timeout: 4000, maxBuffer: 4 * 1024 * 1024 })).stdout;

export async function acpWorkspaceRoot(root) {
  if (!root || !samePath(await realpath(root), root)) throw Error('当前项目目录已变化，请重新打开会话');
  return root;
}

export async function acpProjectFile(binding, value) {
  const root = await acpWorkspaceRoot(binding.nativeProject);
  const source = new SourceRef('chat-file', { binding, root });
  const file = await resolveLocal({ root: source.root, host: '' }, value);
  return { ...file, path: await projectWritablePath(source, file.path) };
}

export async function acpProjectChanges(root) {
  await acpWorkspaceRoot(root);
  if (await gitRead(root, 'rev-parse', '--is-inside-work-tree').catch(() => '') !== 'true\n') return [];
  const base = await gitRead(root, 'rev-parse', '--verify', 'HEAD').then(() => true, () => false);
  const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--numstat', '-z', '--relative'];
  const [tracked, added] = await Promise.all([
    base ? gitRead(root, ...diff, 'HEAD', '--', '.') : Promise.all([
      gitRead(root, ...diff, '--cached', '--', '.'), gitRead(root, ...diff, '--', '.'),
    ]).then(rows => rows.join('')),
    gitRead(root, 'ls-files', '--others', '--exclude-standard', '-z', '--', '.'),
  ]);
  const files = new Map();
  for (const stat of tracked.split('\0')) {
    const record = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(stat);
    if (!record || !filePath(record[3])) continue;
    const [, add, del, name] = record;
    const prior = files.get(name);
    files.set(name, { name, ...(add !== '-' && del !== '-' && { add: Number(add) + (prior?.add || 0), del: Number(del) + (prior?.del || 0) }) });
  }
  for (const name of added.split('\0')) if (filePath(name) && !files.has(name)) files.set(name, { name });
  return [...files.values()];
}

export async function acpImageUpload(file) {
  const mimeType = file.type || file.mime;
  if (!mime.test(mimeType) || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maxImageSize)
    throw Error('图片格式或大小不受支持');
  const image = await readFile(file.path);
  if (image.length !== file.size) throw Error('图片上传尚未完成');
  return { type: 'image', mimeType, data: image.toString('base64') };
}

export async function acpReferencedFiles(binding, mentions) {
  if (!mentions.length) return [];
  const root = await acpWorkspaceRoot(binding.nativeProject);
  const names = [...new Set(mentions.filter(row => row?.trigger !== '/').map(row => row?.path || row?.key))];
  if (names.length > 12 || names.some(name => !filePath(name))) throw Error('文件引用必须属于当前项目');
  return Promise.all(names.map(async name => {
    const target = await realpath(path.join(root, name));
    await projectWritablePath({ root }, target);
    if (!(await stat(target)).isFile()) throw Error('只能引用当前项目中的普通文件');
    return { type: 'resource_link', uri: pathToFileURL(target).href, name };
  }));
}
