import fs from 'node:fs';
import path from 'node:path';
import { readTextBytes, writeVersionedText } from '../../../lib/versioned-text.mjs';
export { digest } from '../../../lib/versioned-text.mjs';
import { insidePath as inside } from '../../../lib/platform.mjs';
import { fail } from './errors.mjs';

export const MAX_TEXT = 256 * 1024;
function resolve(root, input, create = false, list = false) {
  if (fs.realpathSync(root) !== root || !fs.statSync(root).isDirectory()) throw fail('workspace_root_changed',409);
  if (input === '.' && list) return root;
  if (!input || path.isAbsolute(input) || input.includes('\\') || input.includes('\0') ||
      input.split('/').some(p => !p || p === '.' || p === '..')) throw fail('relative_path_required',403);
  let result = root;
  const parts = input.split('/');
  for (let i=0;i<parts.length;i++) {
    result = path.join(result,parts[i]);
    if (create && i===parts.length-1) break;
    const st = fs.lstatSync(result);
    if (st.isSymbolicLink() || (i<parts.length-1 && !st.isDirectory())) throw fail('symlink_or_invalid_path',403);
  }
  if (!inside(root,result) || fs.realpathSync(path.dirname(result)) !== path.dirname(result)) throw fail('workspace_escape',403);
  return result;
}
export function listFiles(root,input,limit=128) {
  const dir=fs.opendirSync(resolve(root,input,false,true));
  const entries=[];let more;
  try{while((more=dir.readSync())&&entries.length<limit)entries.push({name:more.name,type:more.isSymbolicLink()?'symlink-denied':more.isDirectory()?'directory':more.isFile()?'file':'other'});}
  finally{dir.closeSync();}
  return {path:input,entries:entries.sort((a,b)=>a.name.localeCompare(b.name)),truncated:!!more};
}
export function readFile(root,input,max=MAX_TEXT) {
  const r=readTextBytes(resolve(root,input),max);
  return {path:input,text:r.text,size:r.bytes.length,sha256:r.sha256};
}
export function writeFile(root, input, text, expected, publishFile, max = MAX_TEXT) {
  const creating = expected === undefined;
  return { path: input, ...writeVersionedText(() => resolve(root, input, creating), text,
    { expected, max, creating, publishFile }) };
}
