import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { legacySourceDiff } from '../source-fingerprint.mjs';
import { enabled } from './catalog.mjs';
import { officialPageSource, verifyOfficialPage } from './official-page.mjs';
import { main } from './run.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const exec = promisify(execFile);
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const outsideSample = new Set(['overview.ra-actions', 'overview.ra-phone-scope', 'composer.codex-writer', 'composer.codex-release']);

function officialAdapter(directory) {
  const primary = path.join(directory, 'registry.json');
  let registered, identity, page, origin, realHome;

  async function validate({ options, selected, source }) {
    const cases = selected.filter(test => enabled(test, options.suite));
    if (!options.cases.length || !cases.length || cases.some(test => outsideSample.has(test.id)))
      throw Error('正式验收需要显式选定可执行的本机用例');
    const installed = await readJson(path.join(directory, 'cutover.json'));
    const { servedVersion: version, port } = installed;
    const pid = Number(process.env.RA_QA_OFFICIAL_PID || installed.pid);
    if (!/^v\d+$/.test(version) || !Number.isSafeInteger(pid) || pid < 2 || installed.pid !== pid
        || !Number.isInteger(port) || port < 1 || port > 65535)
      throw Error('正式版本、端口和 PID 登记不一致');
    if (installed.diffSha256 && installed.diffSha256 !== source.diffSha256)
      throw Error('正式部署的完整源码指纹不一致');

    const [cwd, runningCwd, args, listeners, post, legacy] = await Promise.all([
      fs.realpath(root), fs.readlink(`/proc/${pid}/cwd`), fs.readFile(`/proc/${pid}/cmdline`, 'utf8'),
      exec('ss', ['-Hltnp', `sport = :${port}`]), readJson(path.join(directory, 'mcp-post.json')), legacySourceDiff(root),
    ]);
    if (runningCwd !== cwd || !args.split('\0').some(arg => arg === 'server/index.mjs' || arg === path.join(cwd, 'server/index.mjs'))
        || !new RegExp(`\\bpid=${pid}[,)]`).test(listeners.stdout) || !post.sameGrantAndIdentity || legacy !== installed.sourceDiff)
      throw Error('正式中继进程、源码或既有 OAuth 证明不匹配');

    const [dirs, proofs, pageSource, home] = await Promise.all([
      fs.readdir(directory, { withFileTypes: true }),
      readJson(process.env.RA_QA_IDENTITY_FILE || path.join(directory, `${version}-worker-identities.json`)),
      officialPageSource(root, version), fs.realpath(os.homedir()),
    ]);
    registered = new Map([[primary, 1]]);
    for (const entry of dirs) {
      if (!entry.isDirectory() || !/^worker-(?:[2-9]|[1-9]\d+)$/.test(entry.name)) continue;
      const file = path.join(directory, entry.name, 'registry.json');
      if (await fs.stat(file).then(stat => stat.isFile(), error => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      })) registered.set(file, Number(entry.name.slice(7)));
    }
    identity = proofs;
    page = pageSource;
    realHome = home;
    origin = `http://127.0.0.1:${port}`;
    return { pid, version, legacySourceDiff: legacy, officialBuild: installed.qaBuild || null };
  }

  function chooseRegistries({ options }) {
    const first = path.resolve(options.registry);
    const files = options.workerRegistries.length || first !== primary
      ? [first, ...options.workerRegistries.map(file => path.resolve(file))]
      : [...registered.keys()].sort((a, b) => registered.get(a) - registered.get(b));
    if (!files.every(file => registered.has(file))) throw Error('只能使用已登记的正式配对浏览器');
    const expected = files.slice(0, options.jobs).map(file => identity[registered.get(file) - 1]);
    if (!expected.every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))
        || new Set(expected).size !== expected.length) throw Error('正式 Worker 缺少互异的签名配对证明');
    return files;
  }

  async function connect({ registry, registryPath, data, open, runMeta }) {
    const browserDirectory = path.join(path.dirname(registryPath), 'private-oauth-browser');
    const profile = path.join(browserDirectory, 'chrome');
    const port = Number(registry.browser.port);
    if (registry.appUrl !== `${origin}/` || registry.browser.profile !== profile
        || registry.relay.dataDir !== path.join(realHome, '.agent-remote')
        || !Number.isInteger(port) || typeof registry.targetId !== 'string')
      throw Error('专用正式 Chrome 配置、已登记页面或中继数据目录不匹配');
    const [chrome, owner] = await Promise.all([
      readJson(path.join(browserDirectory, 'browser.json')), fs.readlink(path.join(profile, 'SingletonLock')),
    ]);
    if (chrome.port !== port || !Number.isSafeInteger(chrome.pid) || !owner.endsWith(`-${chrome.pid}`))
      throw Error('专用 Chrome 进程与已登记 profile 不一致');

    data.browserDiagnostic = { phase: 'connect' };
    const browser = await open(port, registry.targetId);
    const expectedDevice = identity[registered.get(registryPath) - 1];
    const proof = await verifyOfficialPage(browser, origin, data.browserDiagnostic, { refresh: true, expectedDevice, page });
    return { browser: { ...proof, chromePid: chrome.pid }, pid: runMeta.pid,
      identity: { computer: proof.computer, deviceHash: proof.deviceHash },
      contextOptions: { registryConfig: { ...registry, relay: { ...registry.relay, env: {
        HOME: realHome, OPENCODE_URL: 'http://127.0.0.1:4096', ...registry.relay.env,
      } } } } };
  }

  return { defaults: { registry: primary }, validate, chooseRegistries, connect,
    proof: '独立既有正式配对 Chrome，实际手机视口和触控' };
}

const evidence = path.resolve(process.env.RA_QA_OFFICIAL_EVIDENCE_DIR || path.join(root, '_shots/mobile-v533-official'));
main(process.argv.slice(2), officialAdapter(evidence)).then(code => { process.exitCode = code; }, error => {
  console.error(error.message);
  process.exitCode = 1;
});
