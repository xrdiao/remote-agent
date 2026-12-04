import fs from 'node:fs';
import path from 'node:path';

export function configuredExecutable(name, file, { allowBatch = false } = {}) {
  const invalid = message => Object.assign(Error(name + ' ' + message), { code: 'EINVAL', path: file });
  if (typeof file !== 'string' || /\0/.test(file) || !path.isAbsolute(file)
      || process.platform === 'win32' && path.parse(file).root.length === 1)
    throw invalid('必须是绝对可执行路径');
  if (process.platform === 'win32' && !(allowBatch ? /\.(?:exe|com|cmd|bat)$/i : /\.(?:exe|com)$/i).test(file))
    throw invalid('必须是支持的 Windows 可执行文件');
  try {
    fs.accessSync(file, fs.constants.X_OK);
    if (!fs.statSync(file).isFile()) throw Object.assign(Error('not a file'), { code: 'EACCES' });
    return file;
  } catch (cause) {
    throw Object.assign(Error(name + ' 指定的文件不存在或不可执行', { cause }),
      { code: cause.code, path: file, syscall: cause.syscall });
  }
}
