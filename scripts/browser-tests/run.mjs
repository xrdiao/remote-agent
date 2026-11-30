import fs from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { ensurePairedBrowser } from '../paired-browser.mjs';
import { sourceFingerprint, watchSource } from '../source-fingerprint.mjs';
import { Browser, browserDeadline, Unavailable, Unsupported } from './browser.mjs';
import { Context } from './context.mjs';
import { apps, blocks, catalog, plan, enabled } from './catalog.mjs';
import { report, taskStatus, verdict } from './report.mjs';
import { poolPlan, recheckPlan, runSchedule, stopAtBoundary, workerLimit, workerRegistries } from './schedule.mjs';
import { suggestFromDiff } from './suggest.mjs';

const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

async function assertIsolatedMobile(registry) {
  const url = new URL(registry.appUrl), env = registry.relay?.env || {};
  if (registry.isolated !== true || url.hostname !== '127.0.0.1' || !url.port || url.port === '3939'
      || env.HOST !== '127.0.0.1' || String(env.PORT) !== url.port)
    throw new Unavailable('手机版单机验收需要独立 loopback relay 和非生产端口');
  const home = await fs.realpath(env.HOME), profile = await fs.realpath(registry.browser.profile);
  const data = await fs.realpath(registry.relay.dataDir);
  const runningHome = process.env.HOME && await fs.realpath(process.env.HOME);
  const rootDir = path.dirname(home);
  const browserPort = Number(registry.browser.port);
  if (!Number.isInteger(browserPort) || browserPort < 1024 || browserPort > 65535
      || ['3939', '4096', '9222', '9223', '9224', url.port].includes(String(browserPort)))
    throw new Unavailable('需要独立浏览器调试端口');
  if (home === runningHome || data !== path.join(home, '.agent-remote') || path.dirname(profile) !== rootDir
      || profile === home || !path.basename(rootDir).startsWith('ra-mobile-qa-'))
    throw new Unavailable('隔离 HOME、数据目录与专用浏览器 profile 必须属于同一候选目录');
  for (const name of ['CDP_URL', 'DEVIN_CDP_URL', 'CODEX_CDP_URL', 'OPENCODE_URL']) {
    const upstream = env[name] && new URL(env[name]);
    if (!upstream || upstream.hostname !== '127.0.0.1' || !upstream.port
        || ['3939', '4096', '9222', '9223', '9224'].includes(upstream.port))
      throw new Unavailable(`${name} 必须明确指向独立测试端口`);
  }
  if (env.RA_HUB_ADAPTER_URL !== '' || env.RA_CHATGPT_CONFIG !== '')
    throw new Unavailable('候选 relay 必须显式关闭 Hub 与本机 MCP bridge 配置');
}

async function candidateCache(browser, expected) {
  const assets = ['index.html', `js/core.js?v=${expected.slice(1)}`, `sw.js?v=${expected}`];
  const hashes = Object.fromEntries(await Promise.all(assets.map(async asset => [asset,
    createHash('sha256').update(await fs.readFile(path.join(root, 'app', asset.split('?')[0]))).digest('hex')])));
  let observed;
  await browser.wait(async () => {
    observed = await browser.read(`(async()=>{
      const controller=navigator.serviceWorker?.controller;
      if(typeof APP_VERSION!=='string'||!controller||controller.state!=='activated')return null;
      const scope=(await navigator.serviceWorker.getRegistration())?.scope;
      if(!scope)return null;
      const prefix='remote-agent:'+scope+':', names=(await caches.keys()).filter(name=>name.startsWith(prefix));
      const cacheName=prefix+APP_VERSION, assets=${JSON.stringify(assets)};
      const hash=async response=>response?.ok?[...new Uint8Array(await crypto.subtle.digest('SHA-256',await response.arrayBuffer()))]
        .map(value=>value.toString(16).padStart(2,'0')).join(''):null;
      const cache=names.includes(cacheName)?await caches.open(cacheName):null;
      const bytes=await Promise.all(assets.map(asset=>asset.startsWith('sw.js?')
        ?fetch(new URL(asset,scope),{cache:'no-store'}).then(hash):cache?.match(new URL(asset,scope)).then(hash)));
      return {version:APP_VERSION,workerVersion:new URL(controller.scriptURL).searchParams.get('v'),
        names:names.map(name=>name.slice(prefix.length)),hashes:Object.fromEntries(assets.map((asset,i)=>[asset,bytes[i]]))};
    })()`);
    return observed?.version === expected && observed.workerVersion === expected && observed.names.length === 1
      && observed.names[0] === expected && assets.every(asset => observed.hashes[asset] === hashes[asset]);
  }, '候选页面、Service Worker 与当前工作树缓存字节');
  return observed;
}

export function parse(argv, defaults) {
  const options = { suite: 'smoke', registry: path.join(root, '_shots/paired-browser.json'),
    blocks: [], cases: [], apps: [...apps], timeout: 20000, generationTimeout: 120000,
    iterations: 20, stressTimeout: 180000, fusionApp: 'codex', targets: {}, jobs: 4, workerRegistries: [],
    scheduler: 'pool', durationHistory: [], ...defaults };
  const flags = { suite: 'suite', registry: 'registry', blocks: 'blocks', case: 'cases', apps: 'apps',
    timeout: 'timeout', 'generation-timeout': 'generationTimeout', iterations: 'iterations',
    'max-open-ms': 'maxOpenMs', 'stress-timeout': 'stressTimeout', 'fusion-app': 'fusionApp', targets: 'targetFile', computer: 'computer',
    jobs: 'jobs', 'worker-registries': 'workerRegistries', recheck: 'recheck', scheduler: 'scheduler', 'duration-history': 'durationHistory',
    'expect-source': 'expectSource' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') { options.list = true; continue; }
    if (arg === '--mobile') { options.mobile = true; continue; }
    if (arg === '--help') { options.help = true; continue; }
    if (arg === '--suggest-from-diff') { options.suggest = true; continue; }
    const key = flags[arg.slice(2)], value = argv[++i];
    if (!arg.startsWith('--') || !key || !value || value.startsWith('--')) throw new Error('未知或缺值参数：' + arg);
    if (key === 'durationHistory') { options.durationHistory.push(value); continue; }
    options[key] = ['blocks', 'cases', 'apps', 'workerRegistries'].includes(key) ? value.split(',').filter(Boolean)
      : ['timeout', 'generationTimeout', 'iterations', 'maxOpenMs', 'stressTimeout', 'jobs'].includes(key) ? Number(value) : value;
  }
  if (!Number.isSafeInteger(options.jobs) || options.jobs < 1) throw Error('--jobs 必须为正整数');
  if (options.expectSource != null && !/^[0-9a-f]{64}$/.test(options.expectSource))
    throw Error('--expect-source 必须为 64 位小写十六进制 SHA-256');
  if (options.scheduler !== 'pool') throw Error('--scheduler 应为 pool');
  if (!['smoke', 'workflow', 'full', 'stress'].includes(options.suite)) throw new Error('suite 应为 smoke/workflow/full/stress');
  for (const [key, values, allowed] of [['blocks', options.blocks, Object.keys(blocks)], ['apps', options.apps, apps], ['case', options.cases, catalog.map(test => test.id)]])
    for (const value of values) if (!allowed.includes(value)) throw new Error(`${key} 不存在：${value}`);
  for (const key of ['timeout', 'generationTimeout', 'iterations', 'maxOpenMs', 'stressTimeout'])
    if (options[key] != null && (!Number.isInteger(options[key]) || options[key] <= 0)) throw new Error(key + ' 必须为正整数');
  if (!['codex', 'cursor', 'devin'].includes(options.fusionApp)) throw new Error('Fusion 主 Agent 应为 codex/cursor/devin');
  if (!plan(options).length) throw new Error('筛选后没有场景');
  return options;
}

export async function readDurationHistory(options) {
  const files = new Set([...options.durationHistory, options.recheck].filter(Boolean).map(file => path.resolve(file)));
  return Promise.all([...files].map(async file => JSON.parse(await fs.readFile(file, 'utf8'))));
}

const caseResult = ({ id, block, title, refs, app, mode }) => ({ id, block, title, refs, app, mode });
function testDisposition(test, suite) {
  if (test.mode === 'manual') return { status: 'manual', reason: test.reason };
  if (!enabled(test, suite)) return { status: 'not-run', reason: `${suite} 不执行 ${test.mode}；需显式选择对应套件` };
  return null;
}

// Test the runner's accounting/cleanup independently of product implementation.
export async function execute(context, selected, suite, record = () => {}, results = [], shouldStop = () => false, mark = () => {}) {
  const prior = new Map();
  context.selectedCases = new Set(selected.map(test => `${test.app}/${test.id}`));
  for (const test of selected) {
    const row = caseResult(test);
    const disposition = testDisposition(test, suite);
    const dependency = (test.schedule?.dependsOn || []).map(id => prior.get(id.includes('/') ? id : `${test.app || 'shared'}/${id}`))
      .find(result => result && result.status !== 'passed');
    const assertions = context.assertions.length, events = context.b.events.length, steps = context.b.steps.length, start = Date.now();
    const nativeCreateStart = context.nativeCreateMs;
    if (shouldStop()) { row.status = 'not-run'; row.reason = '已完成当前原生回读，后续队列停止'; }
    else if (disposition) Object.assign(row, disposition);
    else if (dependency) {
      row.status = 'blocked'; row.failureKind = 'prerequisite'; row.prerequisite = dependency.id;
      row.reason = `依赖场景 ${dependency.id} 的状态为 ${dependency.status}`;
    }
    else {
      const lastTarget = test.id === 'stress.last-target';
      const details = { case: test.id, app: test.app, mode: test.mode };
      row.startedAtMs = start;
      mark('case', details);
      await record(`${test.id}${test.app ? '/' + test.app : ''}…`);
      const waits = [], previousObserver = context.b.observeWait;
      context.b.observeWait = wait => waits.push(wait);
      try {
        context.test = test;
        const shared = context.sharedCases?.get(`${test.app}/${test.id}`);
        if (shared && test.schedule?.sharedRun) {
          row.sharedRun = { from: shared.source, steps: shared.steps, events: shared.events };
          context.assertions.push(...shared.assertions);
          if (shared.error) throw shared.error;
          row.evidence = shared.evidence;
        } else row.evidence = await test.run(context, test.app);
        if (context.assertions.length === assertions) throw Object.assign(new Error('场景没有执行任何断言'), { kind: 'automation' });
        row.status = 'passed';
      } catch (error) {
        row.status = error instanceof Unsupported ? 'unsupported' : error instanceof Unavailable ? 'blocked' : 'failed'; row.reason = error.message;
        row.failureKind = error.kind || (error instanceof Unsupported ? 'capability' : error instanceof Unavailable ? 'prerequisite' : 'undetermined');
        row.prerequisite = error.prerequisite;
        row.error = { name: error.name, stack: error.stack, code: error.code };
        if (error.stressProgress) row.stressProgress = error.stressProgress;
        try {
          row.state = await (lastTarget ? browserDeadline(5000, '压力失败取证', () => context.b.snapshot()) : context.b.snapshot());
        } catch (error) { row.snapshotError = error.message; }
        if (!lastTarget && row.status !== 'unsupported') {
          try { row.screenshot = await context.b.screenshot(`${test.id}-${test.app || 'shared'}`); } catch (error) { row.screenshotError = error.message; }
        }
      } finally {
        row.assertions = context.assertions.slice(assertions); row.steps = context.b.steps.slice(steps);
        row.events = context.b.events.slice(events); row.endedAtMs = Date.now();
        row.durationMs = row.endedAtMs - start;
        // A real uncaught page error is a failure even if a button-level assertion passed.
        if (row.status === 'passed' && [row.events, row.sharedRun?.events || []].some(events => events.some(event => event.type === 'exception'))) {
          row.status = 'failed'; row.reason = '场景期间出现未捕获的浏览器异常'; row.failureKind = 'product';
        }
        const cleanupStarted = performance.now();
        try {
          mark('case-cleanup', details);
          row.dismissed = await (lastTarget ? browserDeadline(5000, '压力场景收尾', () => context.b.dismiss()) : context.b.dismiss());
          if (row.dismissed?.length && row.status === 'passed') {
            row.status = 'failed'; row.failureKind = 'automation'; row.reason = '场景遗留遮挡界面：' + row.dismissed.join(', ');
          }
        } catch (error) {
          row.cleanupError = error.message;
          if (row.status === 'passed') { row.status = 'failed'; row.failureKind = 'automation'; row.reason = `场景收尾失败：${error.message}`; }
        } finally {
          context.b.observeWait = previousObserver;
          const timings = { generationMs: 0, navigationMs: 0, timeoutMs: 0, nativeCreateMs: (context.nativeCreateMs || 0) - (nativeCreateStart || 0),
            cleanupMs: Math.round(performance.now() - cleanupStarted) };
          for (const wait of waits) {
            if (/导航|首屏|会话装载|页面过渡|项目目录入口|项目创建或信任/.test(wait.label))
              timings.navigationMs += wait.durationMs;
            else if (test.mode === 'generate' && (/进入生成状态/.test(wait.label)
                || (wait.limitMs === context.options?.generationTimeout
                  && /生成|本轮结束|结束并同步正文|轮次|原生回复|自动执行|原生问|原生权限|原生命令完成|原生输出|原生运行|原生完成/.test(wait.label))))
              timings.generationMs += wait.durationMs;
            if (wait.status === 'timeout') timings.timeoutMs += wait.durationMs;
          }
          row.timings = timings;
          row.waits = waits;
          for (const [name, durationMs] of [['native-generation', timings.generationMs], ['navigation', timings.navigationMs],
            ['native-create', timings.nativeCreateMs], ['timeout', timings.timeoutMs]])
            if (durationMs) mark(name, { ...details, durationMs });
        }
      }
    }
    prior.set(`${test.app || 'shared'}/${test.id}`, row);
    results.push(row); await record(row);
  }
  return results;
}

async function candidateBrowser({ options, registry, open, saveOriginal, data }) {
  if (options.mobile) await assertIsolatedMobile(registry);
  const paired = await ensurePairedBrowser(registry, { connectPage: async (port, targetId) =>
    (await open(port, targetId, false)).cdp });
  const browser = await saveOriginal();
  if (!options.mobile) return { browser: paired };
  data.candidateCache = await candidateCache(browser, paired.version);
  const identity = await browser.read(`(async()=>{const response=await api('/api/me');const row=await response.json();
    return response.ok&&authed&&ws?.readyState===1&&row.paired&&row.device===currentComputer()?.device
      ? {computer:row.id,device:row.device} : null})()`);
  if (!identity?.computer || !identity.device) throw new Unavailable('未确认独立配对身份');
  await browser.phoneViewport();
  await browser.home();
  await browser.menu();
  await browser.click('#sheet [data-act="hubSettings"]');
  await browser.wait("sheetKind==='hub-settings'&&!document.getElementById('hubPairForm')?.hidden&&document.getElementById('hubPairedActions')?.hidden", '候选环境 Hub 默认关闭');
  const hub = await browser.read("(async()=>{const r=await api('/api/hub');return {http:r.status,state:(await r.json()).state}})()");
  if (hub.http !== 200 || hub.state !== 'disabled') throw new Unavailable('候选 relay 未确认 Hub 关闭');
  data.singleMachineHub = hub.state;
  await browser.dismiss();
  return { browser: paired, identity };
}

function environmentRow(id, title, refs, status, reason) {
  return { id, title, refs, status, reason, failureKind: 'environment' };
}

async function startWorker(state, options, adapter, source, runMeta, claimDevice) {
  const { data, directory, worker } = state;
  data.preflightCount++;
  const start = performance.now();
  try {
    const registryPath = path.resolve(worker.registry);
    const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
    state.options = { ...options, registry: registryPath, registryConfig: registry, appUrl: registry.appUrl,
      mobile: Boolean(adapter || options.mobile) };
    const saveOriginal = async () => {
      if (!state.original) {
        state.original = new Context(state.browser, state.options, directory, directory);
        await state.original.start();
        data.initial = state.original.initial;
      }
      return state.browser;
    };
    const open = async (port, targetId, capture = true) => {
      state.browser = await Browser.connect(port, targetId, directory, options.timeout);
      data.connectionCount++;
      data.connectionId = state.browser.connectionId;
      data.browserPort = Number(port);
      data.targetId = targetId;
      return capture ? saveOriginal() : state.browser;
    };
    const connect = adapter?.connect || candidateBrowser;
    const connection = await connect({ root, options: state.options, registry, registryPath, worker, directory, data,
      open, saveOriginal, source, runMeta });
    await saveOriginal();
    data.browser = connection.browser;
    if (connection.pid != null) data.pid = connection.pid;
    if (connection.contextOptions) Object.assign(state.options, connection.contextOptions);
    if (connection.identity) {
      claimDevice(connection.identity);
      const { computer, device, deviceHash } = connection.identity;
      data.identity = { computer, deviceHash: deviceHash || createHash('sha256').update(device).digest('hex') };
    }
    const viewport = await state.browser.read('({width:innerWidth,height:innerHeight,touch:navigator.maxTouchPoints})');
    state.testOriginal = { ...state.original.original, ...viewport };
    data.testViewport = viewport;
  } finally { data.preflightMs = Math.round(performance.now() - start); }
}

async function closeWorker(state) {
  if (state.closed) return;
  state.closed = true;
  const { data, browser, original, directory } = state;
  const start = performance.now();
  try {
    if (original?.original) {
      data.restoreCount++;
      browser.beginTask(directory);
      data.cleanup = await original.restore();
      if (data.cleanup.errors.length)
        data.results.push(environmentRow('runner.restore', '恢复配对浏览器原现场', ['F05', 'X12'], 'failed', JSON.stringify(data.cleanup.errors)));
      else if (data.cleanup.restoration?.status === 'overview-fallback')
        data.results.push(environmentRow('runner.restore', '恢复配对浏览器原现场', ['F05', 'X12'], 'blocked',
          `已恢复同一电脑的概览，原会话不可恢复：${data.cleanup.restoration.reason}`));
    }
  } catch (error) {
    data.results.push(environmentRow('runner.restore', '恢复配对浏览器原现场', ['F05','X12'], 'failed', error.message));
  } finally {
    browser?.close();
    data.restoreMs = Math.round(performance.now() - start);
    data.finished = new Date().toISOString();
  }
  try { await report(directory, data); }
  catch (error) { data.results.push(environmentRow('runner.evidence', '写入 Worker 原始报告', ['F01'], 'failed', error.message)); }
}

async function runTask(state, task, directory, stop, mark, adapter, source, runMeta, claimDevice) {
  const startedAt = Date.now();
  const data = { ...source, ...runMeta, started: new Date(startedAt).toISOString(), platform: process.platform,
    suite: state.options.suite, worker: state.worker.id, task: task.key,
    scope: { selected: task.tests.map(test => ({ case: test.id, app: test.app })) },
    proof: state.data.proof, results: [] };
  let context;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const progress = path.join(directory, 'progress.jsonl');
  await fs.writeFile(progress, '');
  await fs.writeFile(path.join(directory, 'resources.json'), JSON.stringify({ sessions: [], terminals: [], fusion: [] }) + '\n');
  state.data.tasks.push({ key: task.key, file: path.relative(state.directory, path.join(directory, 'results.json')) });
  try {
    if (!state.data.preflightCount) {
      mark('preflight');
      await startWorker(state, state.options, adapter, source, runMeta, claimDevice);
    }
    data.browser = state.data.browser;
    data.browserDiagnostic = state.data.browserDiagnostic;
    data.connectionId = state.data.connectionId;
    data.identity = state.data.identity;
    data.browserPort = state.data.browserPort;
    data.targetId = state.data.targetId;
    data.pid = state.data.pid ?? data.pid;
    data.initial = state.data.initial;
    state.browser.beginTask(directory);
    context = new Context(state.browser, state.options, directory, adapter ? path.join(directory, 'qa-work') : undefined);
    context.original = state.testOriginal;
    context.computer = state.original.computer;
    context.initial = state.data.initial;
    await execute(context, task.tests, state.options.suite, async row => {
      if (typeof row === 'string') console.log(row);
      else {
        console.log(`${row.status}: ${row.id}${row.app ? '/' + row.app : ''}${row.reason ? ' — ' + row.reason : ''}`);
        await fs.appendFile(progress, JSON.stringify(row) + '\n');
      }
    }, data.results, () => stop.requested() || !state.browser.connected, mark);
  } catch (error) {
    data.workerUnavailable = !context || !state.browser?.connected;
    data.browserDiagnostic = state.data.browserDiagnostic;
    data.results.push(environmentRow('runner.setup', '配对环境和任务初始化', ['F01'], 'blocked', error.message));
    for (const test of task.tests) if (!data.results.some(row => row.id === test.id && row.app === test.app))
      data.results.push({ ...caseResult(test), status: 'blocked', failureKind: 'environment', reason: error.message });
  } finally {
    mark('cleanup');
    const start = performance.now();
    try {
      if (context) {
        data.cleanup = await context.finish({ restore: false });
        if (data.cleanup.errors.length) {
          data.workerUnavailable = true;
          data.results.push(environmentRow('runner.cleanup', '清理本轮资源', ['F05', 'X12'], 'failed', JSON.stringify(data.cleanup.errors)));
        }
      }
    } catch (error) {
      data.workerUnavailable = true;
      data.results.push(environmentRow('runner.cleanup', '清理本轮资源', ['F05', 'X12'], 'failed', error.message));
    }
    data.cleanupMs = Math.round(performance.now() - start);
    const connectionFailure = data.results.some(row => row.error?.code === 'CDP_TRANSPORT'
      || row.events?.some(event => event.type === 'network-error' && event.message === 'net::ERR_CONNECTION_REFUSED'));
    let connected = state.browser?.connected;
    if (connected && connectionFailure) {
      try {
        connected = await browserDeadline(state.options.timeout, '核对同一配对浏览器的连接', () =>
          state.browser.read('typeof authed !== "undefined" && authed && typeof ws !== "undefined" && ws?.readyState === 1'));
      } catch { connected = false; }
    }
    if (state.browser && !connected) {
      data.workerUnavailable = true;
      data.results.push(environmentRow('runner.connection', '配对浏览器连接', ['F01'], 'failed', 'CDP 或原配对连接不可用，当前 Worker 停止领取任务'));
    }
    data.finished = new Date().toISOString();
    try { await report(directory, data); }
    catch (error) {
      data.workerUnavailable = true;
      data.results.push(environmentRow('runner.evidence', '写入任务原始报告', ['F01'], 'failed', error.message));
    }
  }
  return data;
}

export async function main(argv = process.argv.slice(2), adapter = null) {
  const options = parse(argv, adapter?.defaults);
  if (options.help) {
    console.log('用法和场景：scripts/browser-tests/README.md。--list 仅列清单，--suggest-from-diff 只读推荐，--expect-source 核对冻结的完整指纹。');
    return 0;
  }
  if (options.suggest) { console.log(JSON.stringify(await suggestFromDiff(root), null, 2)); return 0; }
  const selected = await recheckPlan(plan(options), options.recheck);
  if (options.list) {
    console.table(selected.map(test => ({ block: test.block, case: test.id, app: test.app || 'shared', mode: test.mode,
      selected: enabled(test, options.suite), refs: test.refs.join(',') })));
    return 0;
  }
  const stop = stopAtBoundary();
  const changes = [];
  let watcher;
  const lifecycle = new Map();
  try {
    watcher = watchSource(root, change => {
      changes.push(change);
      stop.request('检测到验收源码或工具变化，停止派发并清理已登记资源');
    });
    const source = await sourceFingerprint(root);
    if (options.expectSource && options.expectSource !== source.diffSha256)
      throw Error(`--expect-source 不匹配：预期 ${options.expectSource}，当前 ${source.diffSha256}。未连接浏览器。`);
    if (options.targetFile) options.targets = JSON.parse(await fs.readFile(path.resolve(options.targetFile), 'utf8'));
    const runMeta = await adapter?.validate?.({ options, selected, source, root }) || {};
    const files = await adapter?.chooseRegistries?.({ options, source, root }) || [options.registry, ...options.workerRegistries];
    const jobs = workerLimit(options.jobs, files.length);
    if (!jobs) throw Error('没有登记可用的配对浏览器');
    if (jobs > 1 && !options.mobile && !adapter) throw Error('多 Worker 验收要求 --mobile 候选源码与缓存校验');
    const registries = jobs > 1 ? await workerRegistries(files.slice(0, jobs)) : [files[0]];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const directory = path.join(root, '_shots/browser-tests', `${stamp}-${process.platform}-${process.pid}`);
    const started = new Date().toISOString(), start = performance.now();
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const histories = await readDurationHistory(options);
    const runnable = [], skipped = [];
    for (const test of selected) {
      const disposition = testDisposition(test, options.suite);
      if (disposition) skipped.push({ ...caseResult(test), ...disposition });
      else runnable.push(test);
    }
    const tasks = poolPlan(runnable, { histories });
    const workers = registries.map((registry, index) => ({ id: index + 1, registry }));
    const devices = new Map();
    let sequence = 0;
    const scheduled = await runSchedule({
      scheduler: options.scheduler, selected: runnable, tasks, workers, stop,
      onProgress: event => appendFileSync(path.join(directory, 'schedule-progress.jsonl'), JSON.stringify(event) + '\n'),
      execute: async (task, worker, mark) => {
        if (!lifecycle.has(worker.id)) {
          const workerDirectory = path.join(directory, `worker-${worker.id}`);
          await fs.mkdir(workerDirectory, { mode: 0o700 });
          const data = { ...source, ...runMeta, worker: worker.id, started: new Date().toISOString(), platform: process.platform,
            suite: options.suite, proof: adapter?.proof || (options.mobile ? '隔离候选、真实配对 Chrome 手机视口与 CDP 触控' : '既有配对 Chrome 模式'),
            preflightCount: 0, connectionCount: 0, restoreCount: 0, results: [], tasks: [] };
          lifecycle.set(worker.id, { worker, directory: workerDirectory, options, data });
        }
        const state = lifecycle.get(worker.id);
        const taskDirectory = path.join(state.directory, `${stamp}-${process.pid}-w${worker.id}-task-${++sequence}`);
        const name = path.relative(directory, taskDirectory);
        const data = await runTask(state, task, taskDirectory, stop, mark, adapter, source, runMeta, proof => {
          const identity = `${proof.computer}/${proof.device || proof.deviceHash}`;
          if ([...devices.values()].includes(identity)) throw new Unavailable('并行 Worker 的登记配对身份重复');
          devices.set(worker.id, identity);
        });
        const file = path.join(name, 'results.json');
        const rows = data.results.map(row => ({ ...row, worker: worker.id, version: data.browser?.version, source: data.diffSha256,
          workerReport: file, ...(row.screenshot && { screenshot: path.join(name, row.screenshot) }) }));
        const status = taskStatus(rows);
        if (data.workerUnavailable) await closeWorker(state);
        return { name, file, status, reason: rows.find(row => row.status === status && row.reason)?.reason, exit: verdict(rows), rows,
          version: data.browser?.version, source: data.diffSha256, cleanup: data.cleanup, cleanupMs: data.cleanupMs,
          connectionId: data.connectionId, workerUnavailable: data.workerUnavailable };
      },
    });
    await Promise.all([...lifecycle.values()].map(closeWorker));
    const wallClockMs = Math.round(performance.now() - start);
    const runs = [], results = [];
    for (const { task, worker, status, result, reason, ...timing } of scheduled.results) {
      const { rows, ...run } = result || {};
      runs.push({ ...run, key: task.key, worker: worker?.id ?? null,
        cases: task.tests.map(({ id, app }) => [id, app ?? null]), dependsOn: task.dependsOn, estimatedMs: task.estimatedMs,
        status, reason, ...timing });
      if (status === 'failed' && result?.status !== 'failed')
        results.push(environmentRow('runner.worker', '并行执行器异常', [], status, reason));
      if (rows) results.push(...rows);
      else results.push(...task.tests.map(test => ({ ...caseResult(test), worker: worker?.id ?? null,
        status: status === 'failed' ? 'not-run' : status, reason })));
    }
    const workerReports = [...lifecycle.values()].map(state => {
      const file = path.relative(directory, path.join(state.directory, 'results.json'));
      results.push(...state.data.results.map(row => ({ ...row, worker: state.worker.id, workerReport: file })));
      const { results: rows, ...data } = state.data;
      return { ...data, file, exit: verdict(rows) };
    });
    results.push(...skipped);
    let after, sourceError;
    try { after = await sourceFingerprint(root); }
    catch (error) { sourceError = error.message; }
    const drift = changes.length || !after || Object.keys(source).some(key => source[key] !== after[key]);
    if (drift) results.push(environmentRow('runner.source', '核对验收构建与最终源码', ['F01'], 'failed',
      sourceError || '运行中发现源码或工具变化，报告不可作为当前构建的验收证据'));
    const { metrics, timeline } = scheduled;
    await report(directory, { ...source, ...runMeta, started, finished: new Date().toISOString(),
      platform: process.platform, suite: options.suite, proof: adapter?.proof || (runnable.length ? '独立正常配对 profile，动态领取已登记的任务' : '筛选后没有可执行场景'),
      scheduler: options.scheduler, jobs, actualConcurrency: metrics.peakConcurrency, wallClockMs,
      sourceCheck: { valid: !drift, before: source, after, changes, error: sourceError,
        watch: { available: watcher.available, scope: watcher.scope, reason: watcher.reason } },
      metrics, timeline, runs, workers: workerReports, results });
    console.log(`${jobs === 1 ? '报告' : '汇总'}：${path.relative(root, directory)}/report.md`);
    return verdict(results);
  } finally {
    watcher?.close();
    try { await Promise.all([...lifecycle.values()].map(closeWorker)); }
    finally { stop.close(); }
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  main().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
