// Repo sanity checks, run by `npm run check`:
//   1. node --check on every .mjs/.js the project owns.
//   2. Protocol: message types the frontend sends must be handled by the server,
//      and message types the server emits must be handled by the frontend.
//   3. The injected page-helper script must compile and export exactly the names
//      in scripts/page-exports.json.
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { availableParallelism } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { changedPaths, sourceFingerprint } from './source-fingerprint.mjs';
import { stripCode } from './js-code-mask.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = p => path.relative(ROOT, p);
const exec = promisify(execFile);
const jsSource = file => /\.m?js$/.test(file);

let failures = 0;
const fail = msg => { failures++; console.error(`FAIL ${msg}`); };

// Frontend sends types built dynamically (ternaries / string concat).
const SEND_EXTRA = new Set(['codexPick', 'overviewManage', 'saveComputerFile']);
// Server emits that the extraction sees but the frontend does not dispatch on.
const EMIT_OK = new Set([]);

const SKIP_DIRS = new Set(['node_modules', '.git', 'android', '_shots', 'screenshots', '.codegraph', '.runtime']);
const isFragment = p => /(^|[\\/])server[\\/]page[\\/].+\.js$/.test(p);

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (p === path.join(ROOT, 'app', 'katex')) continue;
      yield* walk(p);
    } else if (/\.(mjs|js|html)$/.test(e.name)) {
      yield p;
    }
  }
}

/* 1. syntax */
async function checkSyntax(changed) {
  const jobs = Number(process.env.RA_CHECK_JOBS ?? availableParallelism());
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error('RA_CHECK_JOBS must be a positive integer');
  const paths = changed ? await changedPaths(ROOT) : [...walk(ROOT)].map(rel);
  const files = paths.filter(file => {
    if (!jsSource(file) || isFragment(file)) return false;
    const parts = file.split(/[\\/]/);
    return !parts.slice(0, -1).some(part => SKIP_DIRS.has(part))
      && !(parts[0] === 'app' && parts[1] === 'katex')
      && (!changed || fs.statSync(path.join(ROOT, file), { throwIfNoEntry: false })?.isFile());
  });
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, async () => {
    while (next < files.length) {
      const file = files[next++];
      try {
        await exec(process.execPath, ['--check', path.join(ROOT, file)]);
      } catch (error) {
        fail(`node --check ${file}: ${String(error.stderr || error.message).trim().split('\n')[0]}`);
      }
    }
  }));
  console.log(`ok   syntax: ${files.length} files, ${Math.min(jobs, files.length)} jobs`);
}

/* 2. protocol */
const grab = (files, re) => {
  const out = new Set();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(re)) out.add(m[1]);
  }
  return out;
};

async function checkProtocol() {
  const all = [...walk(ROOT)];
  const appFiles = all.filter(p => rel(p).startsWith('app' + path.sep));
  const serverFiles = all.filter(p => jsSource(p) && !rel(p).startsWith('app' + path.sep) && !rel(p).startsWith('scripts' + path.sep));
  const sent = grab(appFiles, /(?:send|sendQuestion)\(\{\s*t:\s*'([A-Za-z]+)'/g);
  for (const t of SEND_EXTRA) sent.add(t);
  // Server-handled types come from the route table; auth/ack are handled inside ws.mjs itself.
  const { ROUTES } = await import(pathToFileURL(path.join(ROOT, 'server', 'routes.mjs')));
  const handled = new Set([...Object.keys(ROUTES), 'auth', 'ack']);
  const missingHandlers = [...sent].filter(t => !handled.has(t));
  if (missingHandlers.length) fail(`frontend sends but server never handles: ${missingHandlers.join(', ')}`);
  else console.log(`ok   protocol: ${sent.size} sent types all handled`);

  const emitted = new Set([
    ...grab(serverFiles, /emit\(\{\s*t:\s*'([A-Za-z]+)'/g),
    ...grab(serverFiles, /JSON\.stringify\(\{\s*t:\s*'([A-Za-z]+)'/g),
    ...grab([path.join(ROOT, 'server/terminal-service.mjs')], /\{\s*t:\s*'([A-Za-z]+)'/g),
  ]);
  const frontendHandled = new Set([
    ...grab(appFiles, /\.t === '([A-Za-z]+)'/g),
    ...grab(appFiles, /case '([A-Za-z]+)'/g),
    ...grab(appFiles, /\bresultType:\s*'([A-Za-z]+)'/g),
  ]);
  const unhandled = [...emitted].filter(t => !frontendHandled.has(t) && !EMIT_OK.has(t));
  if (unhandled.length) fail(`server emits but frontend never handles: ${unhandled.join(', ')}`);
  else console.log(`ok   protocol: ${emitted.size} emitted types all handled`);
}

/* 3. page-helper exports */
async function pageSource() {
  try {
    const m = await import(pathToFileURL(path.join(ROOT, 'server', 'page', 'build.mjs')));
    if (m.PAGE_SRC) return m.PAGE_SRC;
  } catch {}
  return null;
}

async function checkPageExports() {
  const src = await pageSource();
  if (!src) {
    fail('page helper source not found (server/page/build.mjs)');
  } else {
    let names;
    try {
      const document = { getElementById: () => null };
      const helpers = runInNewContext(src, { document, window: {} }, { timeout: 1000 });
      names = Object.keys(helpers);
      if (Object.values(helpers).some(value => typeof value !== 'function'))
        throw new Error('page helper exports must be functions');
      console.log('ok   page helper bundle initializes');
    } catch (error) {
      fail(`page helper initialization: ${error.message}`);
      return;
    }
    const want = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'page-exports.json'), 'utf8'));
    if (JSON.stringify(names) !== JSON.stringify(want)) {
      const extra = names.filter(n => !want.includes(n));
      const gone = want.filter(n => !names.includes(n));
      fail(`page exports differ: +${extra.join(',') || '∅'} -${gone.join(',') || '∅'}`);
    } else {
      console.log(`ok   page exports: ${names.length} helpers`);
    }
  }
}

/* 4. missing imports */
// A refactor that drops an import line only fails at runtime (ReferenceError). Every call `name(`
// where `name` is exported by a project module must be imported in that file, or bound by a local
// declaration, parameter, destructured binding, method shorthand or catch clause. Only .mjs files
// are scanned; server/page fragments are .js and are skipped by the extension filter.
// Balanced bracket group starting at s[i] === open → [innerText, index just past the closer].
const groupAt = (s, i, open = '(', close = ')') => {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === open) depth++;
    else if (s[j] === close && --depth === 0) return [s.slice(i + 1, j), j + 1];
  }
  return [s.slice(i + 1), s.length];
};
const IDENT = '[A-Za-z_$][\\w$]*';
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'class', 'return', 'else', 'do',
  'try', 'finally', 'throw', 'new', 'typeof', 'await', 'async', 'delete', 'void', 'in', 'of', 'instanceof', 'case', 'yield']);
// Identifiers bound by a destructuring pattern or parameter list; property names before `:` are not bindings.
const collectBinds = (text, set) => {
  for (const m of text.matchAll(new RegExp(IDENT, 'g')))
    if (!/^\s*:/.test(text.slice(m.index + m[0].length))) set.add(m[0]);
};

function checkImports() {
  const modFiles = [];
  for (const d of ['server', 'lib', 'cli', 'scripts'])
    for (const p of walk(path.join(ROOT, d))) if (p.endsWith('.mjs')) modFiles.push(p);

  const exported = new Set();
  const strippedSrc = modFiles.map(f => stripCode(fs.readFileSync(f, 'utf8')));
  modFiles.forEach((f, n) => {
    const s = strippedSrc[n];
    for (const m of s.matchAll(new RegExp(`(?:^|[^\\w$])export\\s+(?:async\\s+)?(?:function\\s*\\*?|const|let|var|class)\\s+(${IDENT})`, 'g'))) exported.add(m[1]);
    for (const m of s.matchAll(/(?:^|[^\w$])export\s*\{([^}]*)\}/g))
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (new RegExp(`^${IDENT}$`).test(name)) exported.add(name);
      }
  });

  modFiles.forEach((f, n) => {
    const s = strippedSrc[n];
    const imported = new Set(), local = new Set();
    for (const m of s.matchAll(/(?:^|[^\w$])import\s+([\w$\s{},*]*?)\s+from\b/g))
      for (const id of m[1].matchAll(new RegExp(IDENT, 'g')))
        if (id[0] !== 'as' && id[0] !== 'from') imported.add(id[0]);
    // const/let/var/class: simple names, destructuring groups, and later declarators in a list.
    for (const m of s.matchAll(/(?:^|[^\w$])(?:class)\s+([A-Za-z_$][\w$]*)/g)) local.add(m[1]);
    for (const m of s.matchAll(/(?:^|[^\w$])(?:const|let|var)\s+/g)) {
      let j = m.index + m[0].length, depth = 0;
      for (; j < s.length; j++) {
        const c = s[j];
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) { if (--depth < 0) break; }
        else if (depth === 0 && c === ';') break;
      }
      let last = m.index + m[0].length;
      depth = 0;
      const head = k => {
        const part = s.slice(last, k).trimStart();
        if (part[0] === '{' || part[0] === '[') collectBinds(groupAt(part, 0, part[0], part[0] === '{' ? '}' : ']')[0], local);
        else local.add(new RegExp(`^${IDENT}`).exec(part)?.[0]);
      };
      for (let k = last; k <= j; k++) {
        const c = s[k];
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
        if (k === j || (c === ',' && depth === 0)) { head(k); last = k + 1; }
      }
    }
    // function declarations/expressions: name + parameter bindings.
    for (const m of s.matchAll(new RegExp(`(?:^|[^\\w$])function\\s*\\*?\\s*(${IDENT})?\\s*\\(`, 'g'))) {
      if (m[1]) local.add(m[1]);
      collectBinds(groupAt(s, m.index + m[0].length - 1)[0], local);
    }
    // arrow functions: single `x =>` params and `(…​) =>` lists.
    for (const m of s.matchAll(/\)\s*=>/g)) {
      let depth = 0, j = m.index;
      for (; j >= 0; j--) { if (s[j] === ')') depth++; else if (s[j] === '(' && --depth === 0) break; }
      if (j >= 0) collectBinds(s.slice(j + 1, m.index), local);
    }
    for (const m of s.matchAll(new RegExp(`(?<![.\\w$])(${IDENT})\\s*=>`, 'g')))
      if (!KEYWORDS.has(m[1])) local.add(m[1]);
    // catch (e) bindings — not .catch(cb), whose callback would leak every identifier inside.
    for (const m of s.matchAll(/(?<![.\w$])catch\s*\(/g)) collectBinds(groupAt(s, m.index + m[0].length - 1)[0], local);
    // object/class method shorthand `name(params) {`: the name is a definition, its params are bindings.
    for (const m of s.matchAll(new RegExp(`(?<![.\\w$])(${IDENT})\\s*\\(`, 'g'))) {
      if (KEYWORDS.has(m[1])) continue;
      const [inner, end] = groupAt(s, m.index + m[0].length - 1);
      if (!/^\s*\{/.test(s.slice(end))) continue;
      local.add(m[1]);
      collectBinds(inner, local);
    }
    const miss = new Set();
    for (const m of s.matchAll(new RegExp(`(?<![.\\w$'"\`])(${IDENT})\\s*\\(`, 'g')))
      if (exported.has(m[1]) && !imported.has(m[1]) && !local.has(m[1])) miss.add(m[1]);
    if (miss.size) fail(`missing imports: ${rel(f)}: ${[...miss].sort().join(', ')}`);
  });
  console.log(`ok   imports: ${modFiles.length} modules`);
}

/* 5. app-shell versions and core precache entries */
async function checkAppShell() {
  const { agentAppearanceAssets, agentAppearanceCss } = await import('../server/agents/appearance.mjs');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'app', 'index.html'), 'utf8');
  const coreJs = fs.readFileSync(path.join(ROOT, 'app', 'js', 'core.js'), 'utf8');
  const workerJs = fs.readFileSync(path.join(ROOT, 'app', 'sw.js'), 'utf8');
  const appVersion = /const APP_VERSION = '(v\d+)'/.exec(coreJs)?.[1];
  const cacheVersion = /const CACHE = CACHE_PREFIX \+ '(v\d+)'/.exec(workerJs)?.[1];
  if (!appVersion || cacheVersion !== appVersion) fail(`app shell version: APP_VERSION=${appVersion}, CACHE=${cacheVersion}`);
  const shellSource = /const SHELL = \[([\s\S]*?)\];/.exec(workerJs)?.[1];
  if (!shellSource) fail('app shell: cannot read the SHELL precache list');
  const shell = [...(shellSource || '').matchAll(/'([^']+)'/g)].map(m => m[1]);
  const driverAssets = agentAppearanceAssets(appVersion?.slice(1));
  shell.push(...driverAssets.map(asset => asset.ref));
  const coreRefs = [...indexHtml.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^\"]+)"/g)]
    .map(m => m[1]).filter(ref => /^(?:js\/|css\/|katex\/|vendor\/(?:xterm\.|(?:preact|htm|d3-overview)\.mjs(?:\?|$))|(?:app\.css|i18n\.js)(?:\?|$))/.test(ref));
  const coreRef = coreRefs.find(ref => ref.split('?')[0] === 'js/core.js');
  if (coreRef !== `js/core.js?v=${appVersion?.slice(1)}`) fail(`app shell version: ${coreRef} does not match APP_VERSION=${appVersion}`);
  for (const ref of coreRefs) {
    const cached = shell.find(item => item.split('?')[0] === ref.split('?')[0]);
    if (cached !== ref) fail(`app shell: index ${ref}; SHELL ${cached || 'missing'}`);
  }
  const files = new Set();
  for (const ref of shell) {
    const file = ref.split('?')[0];
    if (files.has(file)) fail(`app shell: duplicate precache path: ${file}`);
    files.add(file);
    if (ref !== './' && !fs.statSync(path.join(ROOT, 'app', file), { throwIfNoEntry: false })?.isFile())
      fail(`app shell: precache file missing: ${ref}`);
    if (ref.includes('?v=') && !ref.startsWith('vendor/') && !ref.endsWith('?v=' + appVersion?.slice(1)))
      fail(`app shell: ${ref} does not use ${appVersion}`);
  }
  const reads = file => fs.readFileSync(path.join(ROOT, 'app', file), 'utf8');
  const katexFonts = [...reads('katex/katex.min.css').matchAll(/url\(([^)]+\.woff2)\)/g)].map(m => 'katex/' + m[1]);
  const expected = new Set(['./', 'index.html', ...katexFonts]);
  const markupAssets = html => [...html.matchAll(/<(?:script|link|img|use)\b[^>]*\b(?:src|href)="([^"]+)"/g)]
    .map(([, ref]) => ref.split('#')[0]).filter(ref => /^[\w./-]+(?:\?v=[\d.]+)?$/.test(ref));
  for (const ref of markupAssets(indexHtml)) expected.add(ref);
  const manifest = JSON.parse(reads('manifest.webmanifest'));
  for (const icon of manifest.icons) expected.add(icon.src);
  for (const css of [...files].filter(file => /^(?:css\/|app\.css)/.test(file))) {
    for (const [, ref] of reads(css).matchAll(/url\(["']?((?:\.\.\/)?logo-[^)"']+\.svg(?:\?v=\d+)?)["']?\)/g))
      expected.add(path.posix.normalize(path.posix.join(path.posix.dirname(css), ref)));
  }
  for (const [, file] of workerJs.matchAll(/importScripts\('([^']+)'\)/g)) expected.add(file);

  // Nested shell assets, including the separately loaded voice worklet.
  for (const { file, source } of [...files].filter(file => /^(?:js\/.*|push-sw)\.js$/.test(file)
      && fs.existsSync(path.join(ROOT, 'app', file))).map(file => ({ file, source: reads(file) }))) {
    for (const ref of markupAssets(source)) expected.add(ref);
    for (const [, ref] of source.matchAll(/\bfrom ['"]((?:\.\.\/|\.\/)[\w./-]+\?v=\d+)['"]/g))
      expected.add(path.posix.normalize(path.posix.join(path.posix.dirname(file), ref)));
    for (const [, ref] of source.matchAll(/['"]((?:js\/|logo-)[\w./-]+\?v=\d+)['"]/g)) expected.add(ref);
  }
  for (const { name, url, ref } of driverAssets) {
    expected.add(ref);
    if (!fs.readFileSync(path.join(ROOT, 'app', name)).equals(fs.readFileSync(url)))
      fail('app shell: stale driver icon: ' + name);
  }
  if (reads('css/driver-appearance.css') !== agentAppearanceCss(appVersion?.slice(1)))
    fail('app shell: regenerate driver appearance');
  for (const ref of expected) if (!shell.includes(ref)) fail(`app shell: required asset missing from precache: ${ref}`);
  for (const ref of shell) if (!expected.has(ref)) fail(`app shell: unused precache entry: ${ref}`);
  console.log(`ok   app shell: ${shell.length} precache entries, ${katexFonts.length} KaTeX fonts and ${coreRefs.length} core references checked`);

  const terminalPackage = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/@xterm/xterm/package.json'), 'utf8'));
  for (const [asset, source] of [['xterm.js', 'lib/xterm.js'], ['xterm.css', 'css/xterm.css'], ['xterm.LICENSE.txt', 'LICENSE']]) {
    const local = fs.readFileSync(path.join(ROOT, 'app/vendor', asset));
    const installed = fs.readFileSync(path.join(ROOT, 'node_modules/@xterm/xterm', source));
    if (local.toString('utf8').replace(/\r\n/g, '\n') !== installed.toString('utf8').replace(/\r\n/g, '\n'))
      fail(`terminal asset differs from installed xterm ${terminalPackage.version}: ${asset}`);
    if (asset !== 'xterm.LICENSE.txt' && !coreRefs.includes(`vendor/${asset}?v=${terminalPackage.version}`))
      fail(`terminal asset version reference missing: ${asset}`);
  }
  console.log(`ok   terminal assets: xterm ${terminalPackage.version}, JS/CSS/license checked`);
  if (!fs.existsSync(path.join(ROOT, 'server/terminal-shell.bash'))) fail('terminal Shell startup resource is missing');
}

async function checkGlobals() {
  const { checkAppGlobals } = await import('./check-app-globals.mjs');
  const { files, errors } = checkAppGlobals(ROOT);
  for (const error of errors) fail(error);
  if (!errors.length) console.log(`ok   app-globals: ${files} loaded scripts`);
}

async function checkArch() {
  const { collectArchMetrics, archRegressions, archBranchExceptions } = await import('./arch-metrics.mjs');
  const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/refactor/arch-baseline.json'), 'utf8'));
  const whitelist = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/refactor/arch-whitelist.json'), 'utf8'));
  const current = collectArchMetrics(ROOT);
  const regressions = [...archRegressions(current, baseline), ...archBranchExceptions(current, whitelist)];
  for (const message of regressions) fail('arch: ' + message);
  const actionCount = Object.values(current.implementations).reduce((count, actions) => count + Object.keys(actions).length, 0);
  if (!regressions.length) console.log(
    `ok   arch: ${current.outsideDriverBranches.total} reviewed branches, ${current.directNativeImports.total} direct native imports, ${actionCount} action counts within baseline`);
}

async function checkCoreBoundary() {
  const { coreBoundaryErrors } = await import('./check-core-boundary.mjs');
  const errors = coreBoundaryErrors(ROOT, [...walk(ROOT)].filter(jsSource));
  for (const message of errors) fail('core boundary: ' + message);
  if (!errors.length) console.log('ok   core boundary: private ledger and implementation imports');
}

async function checkDriverBoundary() {
  const { driverBoundaryErrors } = await import('./check-driver-boundary.mjs');
  const { agentCatalogScript } = await import('../server/agents/definitions.mjs');
  const errors = driverBoundaryErrors(ROOT);
  const catalog = fs.readFileSync(path.join(ROOT, 'app/js/agent-catalog.js'), 'utf8');
  if (!catalog.endsWith(agentCatalogScript())) errors.push('regenerate app/js/agent-catalog.js from the driver manifests');
  for (const message of errors) fail('driver boundary: ' + message);
  if (!errors.length) console.log('ok   driver boundary: manifests, Rust, Relay, shared renderer and PWA');
}

const checks = new Map([
  ['syntax', checkSyntax],
  ['protocol', checkProtocol],
  ['page-exports', checkPageExports],
  ['imports', checkImports],
  ['app-shell', checkAppShell],
  ['app-globals', checkGlobals],
  ['arch', checkArch],
  ['core-boundary', checkCoreBoundary],
  ['driver-boundary', checkDriverBoundary],
]);

function options(args) {
  let selected, changed = false, freeze = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--only' && !selected) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('--only requires a comma-separated check list');
      selected = value.split(',').map(name => name.trim());
      for (const name of selected) if (!checks.has(name)) throw new Error(`Unknown check: ${name || '(empty)'}`);
      if (new Set(selected).size !== selected.length) throw new Error('--only contains duplicate checks');
    } else if (argument === '--changed' && !changed) changed = true;
    else if (argument === '--freeze' && !freeze) freeze = true;
    else throw new Error(`Unknown or repeated argument: ${argument}`);
  }
  if (freeze && (selected || changed)) throw new Error('--freeze requires the full check and cannot be combined with --only or --changed');
  return { selected: selected || [...checks.keys()], changed, freeze };
}

function runWorker(name, changed, output) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { name, changed },
      stdout: true,
      stderr: true,
    });
    let errors = 0;
    worker.stdout.on('data', chunk => output.write(chunk));
    worker.stderr.on('data', chunk => process.stderr.write(chunk));
    worker.once('message', count => { errors = count; });
    worker.once('error', reject);
    worker.once('exit', code => resolve(errors || Number(code !== 0)));
  });
}

async function runAuxiliary(name, command, args) {
  try {
    const { stdout, stderr } = await exec(command, args, { cwd: ROOT });
    if (stdout) process.stderr.write(stdout);
    if (stderr) process.stderr.write(stderr);
    console.error(`ok   ${name}`);
    return 0;
  } catch (error) {
    if (error.stdout) process.stderr.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    console.error(`FAIL ${name}: ${error.code ?? error.message}`);
    return 1;
  }
}

async function main() {
  const { selected, changed, freeze } = options(process.argv.slice(2));
  const before = freeze ? await sourceFingerprint(ROOT) : null;
  const output = freeze ? process.stderr : process.stdout;
  const pending = selected.map(name => runWorker(name, changed, output));
  if (freeze) {
    const catalog = process.platform === 'win32'
      ? ['cmd.exe', '/d', '/c', 'npm run qa:browser -- --list']
      : ['npm', 'run', 'qa:browser', '--', '--list'];
    pending.push(
      runAuxiliary('git diff --check', 'git', ['diff', '--check']),
      runAuxiliary('git diff --cached --check', 'git', ['diff', '--cached', '--check']),
      runAuxiliary('qa:browser --list', catalog[0], catalog.slice(1)),
    );
  }
  let count = 0;
  for (const result of await Promise.allSettled(pending)) {
    if (result.status === 'fulfilled') count += result.value;
    else {
      count++;
      console.error(`FAIL ${result.reason.message}`);
    }
  }
  if (freeze) {
    const after = await sourceFingerprint(ROOT);
    if (Object.keys(before).some(key => before[key] !== after[key])) {
      count++;
      console.error('FAIL source changed during --freeze');
    }
  }
  if (count) {
    console.error(`\n${count} check(s) failed`);
    process.exitCode = 1;
  } else if (freeze) {
    console.error('\nall checks passed');
    console.log(JSON.stringify({ ...before, checkedAt: new Date().toISOString() }));
  } else console.log('\nall checks passed');
}

if (isMainThread) {
  try { await main(); }
  catch (error) {
    console.error(`FAIL ${error.message}`);
    process.exitCode = 1;
  }
} else {
  try { await checks.get(workerData.name)(workerData.changed); }
  catch (error) { fail(error.message); }
  parentPort.postMessage(failures);
  if (failures) process.exitCode = 1;
}
