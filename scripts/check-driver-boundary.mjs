import fs from 'node:fs';
import path from 'node:path';
import { stripCode } from './js-code-mask.mjs';

const legacyRoutes = [
  ['server/fusion/control.mjs', "execution.app !== 'opencode'"],
  ['server/fusion/remote-peer.mjs', "catalog.app !== 'opencode'"],
];
const generated = new Set(['app/js/agent-catalog.js', 'app/css/driver-appearance.css']);
const bundles = /^(?:app\/(?:vendor|pdfjs|katex|markdown-it)\/)/;
const nativeDir = /^server\/drivers\/(?!shared\/)(?:[a-z][a-z0-9-]*)\//;
const moduleSpec = /\b(?:import\s*(?:\(\s*|(?=['"])|[\w$*\s{},]*?\bfrom\s+)|export\s+(?:\*[\w$\s]*?|\{[^}]*\})\s*from\s*)(['"])([^'"\n]+)\1/g;

export function driverBoundaryErrors(root, { validateManifests = true } = {}) {
  const driversDir = path.join(root, 'server/drivers');
  const drivers = (fs.existsSync(driversDir) ? fs.readdirSync(driversDir, { withFileTypes: true }) : []).filter(entry =>
    entry.isDirectory() && fs.existsSync(path.join(driversDir, entry.name, 'manifest.json')));
  const ids = new Set(drivers.map(entry => entry.name));
  const errors = [];
  for (const { name } of validateManifests ? drivers : []) {
    const manifest = JSON.parse(fs.readFileSync(path.join(driversDir, name, 'manifest.json'), 'utf8'));
    if (manifest.id !== name || manifest.role !== 'executor' ||
        !fs.existsSync(path.join(driversDir, name, 'binding.mjs')))
      errors.push('invalid driver directory: ' + name);
  }

  function* sourceFiles(directory) {
    const full = path.join(root, directory);
    if (!fs.existsSync(full)) return;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      const file = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) yield* sourceFiles(file);
      else if (/\.(?:rs|mjs|js|css|html)$/.test(file)) yield file;
    }
  }

  const strict = ['server/daemon.mjs', ...sourceFiles('server/core'), ...sourceFiles('crates/ra-core/src')];
  const files = [...new Set([...strict, ...sourceFiles('server'), ...sourceFiles('lib'), ...sourceFiles('app')])]
    .filter(file => !generated.has(file) && !bundles.test(file) && !nativeDir.test(file) && fs.existsSync(path.join(root, file)));
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const lines = source.split('\n');
    const idsPattern = [...ids].join('|');
    const literal = "['\"](?:" + idsPattern + ")['\"]";
    const selector = new RegExp('\\[data-(?:app|logo)=["\'](?:' + idsPattern + ')["\']\\]');
    const compares = new RegExp('(?:===?|!==?|\\bcase\\b)\\s*' + literal + '|' + literal + '\\s*(?:===?|!==?)');
    const nativeList = new RegExp('\\[\\s*' + literal + '(?:\\s*,[^\\]\\n]*)?\\]\\.includes\\(');
    if (!/\.(?:css|html|rs)$/.test(file)) {
      const mask = stripCode(source, true);
      for (const match of source.matchAll(moduleSpec)) {
        if (/\s/.test(mask[match.index]) || !match[2].startsWith('.')) continue;
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[2]));
        if (nativeDir.test(target)) errors.push(file + ' directly imports ' + target);
      }
    }
    for (const [index, line] of lines.entries()) {
      if (ids.size && (selector.test(line) || compares.test(line) || nativeList.test(line))) {
        if (!legacyRoutes.some(([owner, snippet]) => file === owner && line.includes(snippet)))
          errors.push(file + ':' + (index + 1) + ' branches on a software ID');
      }
      if (!strict.includes(file)) continue;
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
