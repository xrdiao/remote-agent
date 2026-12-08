import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IS_WIN } from '../../../lib/platform.mjs';

export function devinDatabase(kind, home = homedir(), env = process.env) {
  const appData = path.join(home, 'AppData');
  const roaming = env.APPDATA || path.join(appData, 'Roaming');
  const local = env.LOCALAPPDATA || path.join(appData, 'Local');
  const roots = kind === 'sessions'
    ? IS_WIN ? [local, roaming] : [env.XDG_DATA_HOME || path.join(home, '.local', 'share')]
    : IS_WIN ? [roaming, local] : [env.XDG_CONFIG_HOME || path.join(home, '.config')];
  const relative = kind === 'sessions' ? ['devin', 'cli', 'sessions.db'] : ['Devin', 'User', 'globalStorage', 'state.vscdb'];
  return roots.filter(root => path.isAbsolute(root)).map(root => path.join(root, ...relative)).find(existsSync);
}

export function readDevinDatabase(file, sql, parameter) {
  if (!file) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).get(parameter); }
  finally { db.close(); }
}
