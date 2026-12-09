import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, insidePath } from '../../../lib/platform.mjs';
import { workspaceRoot } from '../../agent/task-workspace.mjs';
import { windowsMcpPath } from './platform/windows.mjs';

export * from '../../agent/task-workspace.mjs';

const fileActions = new Set(['list_files', 'read_file', 'grep_files', 'create_file', 'save_file', 'patch_file']);
const terminalActions = new Set(['open_terminal', 'run_command']);

// Keep descendants lexical here. The file service opens the path itself and
// rejects links and unsafe names at every component, including on Windows.
function fileWithinRoot(input, root) {
  const value = IS_WIN ? input.replaceAll('\\', '/') : input;
  if (value.includes('\\') || value.split('/').includes('..'))
    throw Error('relative_path_required');
  if (IS_WIN && (/^\/{2}[?.]\//.test(value) || /^[a-z]:(?!\/)/i.test(value)))
    throw Error('relative_path_required');
  let relative = value;
  if (path.isAbsolute(value)) {
    if (IS_WIN && !/^[a-z]:\//i.test(value)) throw Error('relative_path_required');
    if (!insidePath(root, value)) throw Error('workspace_escape');
    relative = path.relative(root, value).split(path.sep).join('/');
  }
  relative = relative.split('/').filter(part => part && part !== '.').join('/') || '.';
  return IS_WIN ? windowsMcpPath(relative) : relative;
}

function directoryPath(input, root) {
  if (path.isAbsolute(input) || /^file:\/\//i.test(input)) return input;
  if (IS_WIN && /^[a-z]:/i.test(input)) throw Error('invalid_project_path');
  const resolved = path.resolve(root, input);
  if (!insidePath(root, resolved)) throw Error('workspace_escape');
  return resolved;
}

export function normalizeMcpPaths(action, args) {
  if (fileActions.has(action)) return { ...args, path: fileWithinRoot(args.path, workspaceRoot()) };
  if (terminalActions.has(action)) {
    const root = workspaceRoot();
    const resolved = path.resolve(root, args.cwd);
    if (action === 'run_command' && !insidePath(root, resolved)) throw Error('workspace_escape');
    // Preserve the existing interactive terminal scope.
    return { ...args, cwd: insidePath(root, resolved) ? path.relative(root, resolved) || '.' : resolved };
  }
  if (args.project_path !== undefined) return { ...args, project_path: directoryPath(args.project_path, workspaceRoot()) };
  if (action === 'list_sessions' && args.workspace !== undefined)
    return { ...args, workspace: directoryPath(args.workspace, workspaceRoot()) };
  return args;
}

export function checkCommandDirectory(root, directory) {
  if (!insidePath(root, directory)) throw Error('workspace_escape');
  const resolved = fs.realpathSync(directory);
  if (!insidePath(fs.realpathSync(root), resolved)) throw Error('workspace_escape');
  if (!fs.statSync(resolved).isDirectory()) throw Error('path_not_directory');
  return resolved;
}
