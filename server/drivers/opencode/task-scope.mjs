import fs from 'node:fs';
import path from 'node:path';
import { insidePath } from '../../../lib/platform.mjs';
import { TaskAdapterError } from '../../agent/task-adapter.mjs';

const denied = () => new TaskAdapterError('definitely_not_applied', 'native_task_scope_unconfirmed');

function scopePath(root, name) {
  if (typeof name !== 'string' || !name || /[\\*?\[\]\0]/.test(name)) throw denied();
  const resolved = path.resolve(root, name);
  if (!insidePath(root, resolved) || /[*?\[\]]/.test(resolved)) throw denied();
  let current = root;
  for (const part of path.relative(root, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { if (fs.lstatSync(current).isSymbolicLink()) throw denied(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return resolved;
}

async function taskScope(driver, binding, scope, options) {
  const root = fs.realpathSync(binding.projectPath);
  const project = await driver.runtime.readProject(root, options);
  const base = [project?.worktree, ...(project?.sandboxes ?? [])].flatMap(value => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) return [];
    try { const rootPath = fs.realpathSync(value); return insidePath(rootPath, root) ? [rootPath] : []; }
    catch { return []; }
  }).sort((left, right) => right.length - left.length)[0];
  if (!base) throw denied();
  const entries = scope.paths.map(name => {
    const target = scopePath(root, name);
    const directory = name === '.' || name.endsWith('/') || fs.statSync(target, { throwIfNoEntry: false })?.isDirectory();
    return { target, directory };
  });
  // Deny every tool by default, including plugins and shell. Permit only the
  // native file tools represented by the persisted execution scope.
  const rules = [{ permission: '*', pattern: '*', action: 'deny' },
    { permission: 'question', pattern: '*', action: 'allow' }];
  for (const { target, directory } of entries) {
    const relative = path.relative(base, target).split(path.sep).join('/');
    const patterns = [target, ...(relative ? [relative] : [])];
    if (directory) patterns.push(target + '/*', ...(relative ? [relative + '/*'] : []));
    for (const pattern of new Set(patterns)) {
      rules.push({ permission: 'read', pattern, action: 'allow' });
      if (scope.access === 'write') rules.push({ permission: 'edit', pattern, action: 'ask' });
    }
  }
  return { root, base, entries, rules };
}

export async function installTaskScope(driver, binding, scope, options) {
  const { rules } = await taskScope(driver, binding, scope, options);
  await driver.settings.setPermissionRules(binding, rules, options);
  const session = await driver.session.readSession(binding, options);
  if (session?.id !== binding.threadId || !Array.isArray(session.permission) || session.permission.length !== rules.length
      || !rules.every((rule, index) => ['permission','pattern','action'].every(key => session.permission[index]?.[key] === rule[key])))
    throw denied();
}

export async function checkScopedApproval(driver, binding, scope, request, options) {
  if (request.permission !== 'edit' || scope.access !== 'write' || !request.patterns?.length) throw denied();
  const { root, base, entries } = await taskScope(driver, binding, scope, options);
  for (const name of request.patterns) {
    if (typeof name !== 'string' || !name) throw denied();
    const target = scopePath(root, path.resolve(base, name));
    if (!entries.some(entry => entry.directory ? insidePath(entry.target, target) : entry.target === target))
      throw denied();
  }
}
