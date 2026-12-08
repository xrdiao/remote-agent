import fs from 'node:fs';
import path from 'node:path';
import { stripCode } from './js-code-mask.mjs';

const publicModules = new Set(['index', 'driver', 'pwa', 'mcp', 'protocol', 'clients', 'peer', 'lifecycle', 'maintenance', 'receipts']
  .map(entry => 'server/core/' + entry + '.mjs'));
const independentSqlite = new Set(['server/hub/storage.mjs', 'server/agent/task-diagnostics.mjs']);
const specifiers = /\b(?:import\s*(?:\(\s*|(?=['"])|[\w$*\s{},]*?\bfrom\s+)|export\s+(?:\*[\w$\s]*?|\{[^}]*\})\s*from\s+|require\s*\(\s*)(['"])([^'"\n]+)\1/g;
const reserved = /['"\x60](?:core\.sqlite|ra-core-v1\.sqlite|ra-mcp-tasks-v1|ra-mcp-operations(?:-archive-v1)?|ra-mcp-request-ids-(?:v2|archive-v2)|kernel-cutover-v1\.json|kernel-ledger-v1|archive-unknown-v1|peer-native-requests\.json|fusion\.json(?:\.runs)?)['"\x60]/;
const posix = name => name.split(path.sep).join('/');

export function coreBoundaryErrors(root, sourceFiles) {
  const errors = [];
  for (const file of sourceFiles) {
    const name = posix(path.relative(root, file));
    if (!/^(?:server|lib|cli|scripts|app)\//.test(name) || name.startsWith('server/core/')) continue;
    const source = fs.readFileSync(file, 'utf8');
    const stripped = stripCode(source);
    for (const hit of source.matchAll(specifiers)) {
      if (/\s/.test(stripped[hit.index])) continue;
      const target = hit[2].startsWith('.') ? path.posix.join(path.posix.dirname(name), hit[2]) : hit[2];
      if (target.startsWith('server/core/') && !publicModules.has(target))
        errors.push(name + ' imports a core implementation module: ' + target);
      if (target === 'node:sqlite' && !independentSqlite.has(name))
        errors.push(name + ' opens SQLite outside core');
    }
    for (const hit of source.matchAll(new RegExp(reserved, 'g')))
      if (!/\s/.test(stripped[hit.index])) errors.push(name + ' references a private ledger path: ' + hit[0]);
  }
  for (const name of ['server/kernel', 'server/ra-core'])
    if (fs.existsSync(path.join(root, name)) && fs.readdirSync(path.join(root, name)).length)
      errors.push(name + ' still contains runtime modules');
  return errors;
}
