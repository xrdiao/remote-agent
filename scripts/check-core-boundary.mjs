import fs from 'node:fs';
import path from 'node:path';
import { stripCode } from './js-code-mask.mjs';

const publicModules = new Set(['driver', 'pwa', 'mcp', 'protocol', 'clients', 'peer', 'lifecycle', 'maintenance', 'receipts']
  .map(entry => 'server/core/' + entry + '.mjs'));
const independentSqlite = new Set([
  'server/hub/storage.mjs', 'server/agent/task-diagnostics.mjs', 'server/control-log.mjs',
]);
const retiredWriters = new Set(['tasks', 'operations', 'task-store', 'database', 'index']
  .map(entry => 'server/core/' + entry + '.mjs'));
const legacyImport = 'server/core/legacy-import-database.mjs';
const explicitReadOnlySqlite = new Set(['server/core/maintenance.mjs', 'server/core/workspace-journal.mjs']);
const ownCorePath = new Set([
  legacyImport, 'server/core/maintenance.mjs', 'server/core/rust-runtime.mjs', 'server/core/data-retention.mjs',
]);
const coreFile = 'core' + '.sqlite';
const sqliteModule = /(['"`])(?:node:sqlite|better-sqlite3|sqlite3|sql\.js)\1/g;
const specifiers = /\b(?:import\s*(?:\(\s*|(?=['"])|[\w$*\s{},]*?\bfrom\s+)|export\s+(?:\*[\w$\s]*?|\{[^}]*\})\s*from\s+|require\s*\(\s*)(['"])([^'"\n]+)\1/g;
const reserved = /['"\x60](?:core\.sqlite|ra-core-v1\.sqlite|ra-mcp-tasks-v1|ra-mcp-operations(?:-archive-v1)?|ra-mcp-request-ids-(?:v2|archive-v2)|kernel-cutover-v1\.json|kernel-ledger-v1|archive-unknown-v1|peer-native-requests\.json|fusion\.json(?:\.runs)?)['"\x60]/;
const posix = name => name.split(path.sep).join('/');

export function coreBoundaryErrors(root, sourceFiles) {
  const errors = [];
  for (const file of sourceFiles) {
    const name = posix(path.relative(root, file));
    if (!/^(?:server|lib|cli|scripts|app)\//.test(name)) continue;
    const source = fs.readFileSync(file, 'utf8');
    const code = stripCode(source);
    const literals = stripCode(source, true);
    for (const hit of source.matchAll(specifiers)) {
      if (/\s/.test(code[hit.index])) continue;
      const target = hit[2].startsWith('.') ? path.posix.join(path.posix.dirname(name), hit[2]) : hit[2];
      if (retiredWriters.has(target)) errors.push(name + ' imports retired JS core: ' + target);
      if (target === legacyImport && name !== 'server/core/import-legacy.mjs')
        errors.push(name + ' imports the one-time SQLite writer');
      if (!name.startsWith('server/core/') && target.startsWith('server/core/') && !publicModules.has(target))
        errors.push(name + ' imports a core implementation module: ' + target);
    }
    for (const hit of source.matchAll(sqliteModule)) {
      if (literals[hit.index] !== '§') continue;
      if (!independentSqlite.has(name) && !explicitReadOnlySqlite.has(name) && name !== legacyImport)
        errors.push(name + ' accesses SQLite outside its authorized module');
    }
    if (explicitReadOnlySqlite.has(name)) {
      const constructors = [...source.matchAll(/\bnew\s+DatabaseSync\s*\([^,\n]+,\s*\{\s*readOnly:\s*true\s*\}\s*\)/g)]
        .filter(hit => code[hit.index] === 'n');
      const uses = [...code.matchAll(/\bDatabaseSync\b/g)];
      if (constructors.length !== 1 || uses.length !== 2)
        errors.push(name + ' must open SQLite with a literal readOnly: true');
    }
    for (const hit of source.matchAll(new RegExp(reserved, 'g'))) {
      if (literals[hit.index] !== '§') continue;
      const ledger = hit[0].slice(1, -1);
      if (ledger === coreFile ? !ownCorePath.has(name) : !name.startsWith('server/core/'))
        errors.push(name + ' references a private ledger path: ' + hit[0]);
    }
  }
  for (const name of retiredWriters)
    if (fs.existsSync(path.join(root, name))) errors.push(name + ' restores a retired JS writer');
  for (const name of ['server/kernel', 'server/ra-core'])
    if (fs.existsSync(path.join(root, name)) && fs.readdirSync(path.join(root, name)).length)
      errors.push(name + ' still contains runtime modules');
  return errors;
}
