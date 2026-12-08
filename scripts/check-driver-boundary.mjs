import fs from 'node:fs';
import path from 'node:path';

export function driverBoundaryErrors(root) {
  const driversDir = path.join(root, 'server/drivers');
  const drivers = fs.readdirSync(driversDir, { withFileTypes: true }).filter(entry =>
    entry.isDirectory() && fs.existsSync(path.join(driversDir, entry.name, 'manifest.json')));
  const ids = new Set(drivers.map(entry => entry.name));
  const errors = [];
  for (const { name } of drivers) {
    const manifest = JSON.parse(fs.readFileSync(path.join(driversDir, name, 'manifest.json'), 'utf8'));
    if (manifest.id !== name || manifest.role !== 'executor' ||
        !fs.existsSync(path.join(driversDir, name, 'binding.mjs')))
      errors.push('invalid driver directory: ' + name);
  }

  function* sourceFiles(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const file = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) yield* sourceFiles(file);
      else if (/\.(rs|mjs)$/.test(file)) yield file;
    }
  }

  const files = ['server/daemon.mjs', ...sourceFiles('server/core'), ...sourceFiles('crates/ra-core/src')];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      const literals = line.matchAll(/["']([a-z][a-z0-9-]*)(?=[:'"])/g);
      for (const [, id] of literals) {
        if (!ids.has(id)) continue;
        // The cursor field is part of the pagination RPC.
        if (id === 'cursor' && (line.includes('string(args, "cursor")') || /"cursor"\s*:/.test(line))) continue;
        errors.push(file + ':' + (index + 1) + ' embeds driver ' + id);
      }
      const direct = /drivers\/([a-z][a-z0-9-]*)\//.exec(line);
      if (direct && ids.has(direct[1])) errors.push(file + ':' + (index + 1) + ' directly imports driver ' + direct[1]);
    }
  }
  return errors;
}
