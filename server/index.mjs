import { isWindowAgent } from './agents/definitions.mjs';
import { openCodeDriver } from './drivers/opencode/index.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, PORT, HOST, CDP_URL, EDITORS, TUNNEL, PUBLISH_REPO, ALLOWED_ORIGINS, loadConfig } from './config.mjs';
import { DATA_DIR, computerId, listDevices, saveState, saveConfig, normalizeAppUrl } from '../lib/auth.mjs';
import { startWatcher } from '../lib/notify.mjs';
import { themeFor } from '../lib/theme.mjs';
import { warmHighlighter } from '../lib/highlight.mjs';
import { listWindows } from './windows.mjs';
import { handleApi } from './http/api.mjs';
import { relayHttp } from './http/relay.mjs';
import { SECURITY_HEADERS, serveApp, json, corsHeaders, originAllowed } from './http/static.mjs';
import { attachWss, deviceLatencyMs } from './ws.mjs';
import { startKernelRelay } from './kernel/relay-runtime.mjs';
import { writeContinuousShadowDiff } from './kernel/ledger-inventory.mjs';
import { sessionLibrarySnapshot } from '../lib/session-library.mjs';
import { preloadVoice } from './voice/service.mjs';
import { offerFirstPairing } from './util.mjs';
import { run } from './publish/pages.mjs';
import { startTunnel } from './publish/tunnel.mjs';
import { startProjectWindowCleanup } from './project-windows.mjs';
import { NativeCdp, nativeWindow, nativeTargets, startNativeWindows } from './native-windows.mjs';

import { AGENT_REGISTRY } from './apps/index.mjs';
import { AGENT_LIFECYCLES } from './agents/registry.mjs';
import { fusionRuntime } from './fusion/runner.mjs';
import { attachFusionPresenter } from './fusion/presenter.mjs';
import { terminalService } from './terminal-service.mjs';
import { codexBackend } from './drivers/codex/app-server/index.mjs';
import { authorizeClaudeQueueMcp, claudeDriver, startClaudeQueue } from './drivers/claude/index.mjs';
import { initializeUploads } from '../lib/uploads.mjs';
import { stopPeerJobs } from './peer/jobs.mjs';
import { connectNativeTaskSignals } from './agent/native-task-signals.mjs';
import { startDispatchRecovery, watchDispatchOccupancy } from './agent/dispatch-capacity.mjs';
import { startTaskDiagnosticRetention } from './agent/task-diagnostics.mjs';
import { TASK_APPS } from './integrations/ra-mcp/task-store.mjs';
import { watchUnknownTaskReceipts } from './integrations/ra-mcp/tasks.mjs';
import { initializeDurableTaskDispatch } from './integrations/ra-mcp/tools.mjs';
import { listenForWorkWakeups } from './integrations/ra-mcp/work-wakeup.mjs';
import { SessionRecovery } from './ws/recovery.mjs';
import { RaCoreJournal } from './ra-core/journal.mjs';
import { createOriginRegistry } from './ra-core/origin.mjs';
import { createNodeRegistry } from './ra-core/registry.mjs';
import { createRaCoreService } from './ra-core/service.mjs';

const recovery = new SessionRecovery();
const stopDriverLifecycles = [];
let raCore, raCoreJournal, chatgptBridge, hubAdapter, pairedHub, pairedHubInstance;
const remoteMcpUrl = process.env.RA_MCP_PUBLIC_URL || CONFIG.mcp?.publicUrl;
const hubUrl = process.env.RA_HUB_ADAPTER_URL || '';
const getPairedHub = () => pairedHub ??= import('./hub/adapter.mjs')
  .then(({ createPairedHubAdapter }) => pairedHubInstance = createPairedHubAdapter({
    defaultUrl: hubUrl, getReceiptTickets, onPaired: () => hubAdapter?.close(),
    mobileUrl: () => {
      const address = server.address();
      if (!address?.port) return '';
      const host = address.address === '::' ? '::1' : address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
      return 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + address.port;
    },
  }));
let remoteMcp, stopDurableTaskDispatch, workWakeupSocket;
const overviewEntries = [{ id: 'pwa', name: 'PWA' }];
const getRemoteMcp = () => remoteMcp ??= Promise.all([import('./integrations/ra-mcp/server.mjs'), import('./peer/agent.mjs')])
  .then(([{ createRemoteMcpServer, configuredMcpPhones }, { agentPeerTransport }]) => {
    const mcp = createRemoteMcpServer(remoteMcpUrl, {
      getPairedHub: () => agentPeerTransport(pairedHubInstance),
      phoneEnabled: configuredMcpPhones(CONFIG),
    });
    stopDurableTaskDispatch = initializeDurableTaskDispatch(mcp.auth.canDispatch);
    authorizeClaudeQueueMcp(mcp.auth.canDispatch);
    for (const lifecycle of AGENT_LIFECYCLES) lifecycle.authorizeQueue?.(mcp.auth.canDispatch);
    if (mcp.manualWakeup) void listenForWorkWakeups(DATA_DIR, mcp.manualWakeup)
      .then(socket => { workWakeupSocket = socket; })
      .catch(() => console.error('[ra-mcp] local Work wakeup socket unavailable'));
    overviewEntries.push({ id: 'mcp', name: 'MCP' });
    return mcp;
  });

const getReceiptTickets = async () => remoteMcpUrl ? (await getRemoteMcp()).auth.receiptTickets : undefined;

function initializeRaCore() {
  try {
    raCoreJournal = new RaCoreJournal(DATA_DIR);
    const id = computerId();
    raCore = createRaCoreService({ journal: raCoreJournal, nodes: createNodeRegistry(id),
      origins: createOriginRegistry({ computerId: id, sessions: device => recovery.activeSessions(device),
        agents: AGENT_REGISTRY, openCodeDriver }) });
  } catch (error) {
    raCoreJournal?.close();
    raCoreJournal = undefined;
    const sqliteCode = error.errcode & 0xff;
    const reason = sqliteCode === 5 || sqliteCode === 6 ? '无法获取操作日志的 SQLite 独占锁' : '操作日志不可用';
    console.error(`[ra-core] ${reason}，RA Core API 已停用`);
  }
}

let stopClaudeQueue, stopUnknownTaskReceipts, stopKernelRelay;
const stopDispatchOccupancy = watchDispatchOccupancy();
const stopTaskDiagnostics = startTaskDiagnosticRetention();

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => {
  stopDispatchOccupancy();
  stopUnknownTaskReceipts?.();
  stopKernelRelay?.();
  fusionRuntime.stopReconciliation();
  stopTaskDiagnostics();
  stopDurableTaskDispatch?.();
  workWakeupSocket?.close();
  hubAdapter?.close();
  pairedHubInstance?.close();
  try { chatgptBridge?.close(); } catch (error) { console.error('[chatgpt] bridge cleanup failed'); }
  raCoreJournal?.close();
  try { stopPeerJobs(); } catch (error) { console.error('[peer]', error.message); }
  terminalService.dispose();
  openCodeDriver.runtime.close();
  stopClaudeQueue?.();
  claudeDriver.runtime.close();
  codexBackend.close();
  for (const stop of stopDriverLifecycles) stop?.();
  for (const lifecycle of AGENT_LIFECYCLES) lifecycle.close?.();
  process.exit(code);
});

const server = http.createServer(relayHttp(async (req, res, url) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(originAllowed(req) ? 204 : 403, corsHeaders(req));
    return res.end();
  }
  // The same app also runs from GitHub Pages; there url.json holds the encrypted relay address instead.
  if (remoteMcpUrl && (url.pathname === '/mcp' || url.pathname.startsWith('/oauth/')
      || url.pathname.startsWith('/.well-known/oauth-') || url.pathname === '/.well-known/openid-configuration')) {
    try {
      return (await getRemoteMcp()).handle(req, res, url);
    }
    catch (error) { console.error('[ra-mcp] unavailable: ' + error.message);
      return json(req, res, 503, { error: 'ra_mcp_unavailable' }); }
  }
  if (url.pathname === '/url.json') return json(req, res, 200, { self: true });
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url.pathname, raCore, getPairedHub, overviewConnection, getReceiptTickets);
  if (req.method === 'GET' && serveApp(res, url.pathname === '/' ? 'index.html' : url.pathname)) return;
  res.writeHead(404, SECURITY_HEADERS).end('not found');
}));
const sockets = attachWss(server, recovery);
const overviewConnection = deviceId => ({ entries: overviewEntries, latencyMs: deviceLatencyMs(sockets, deviceId) });

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const orphanUploads = initializeUploads(path.join(DATA_DIR, 'uploads'), listDevices().map(device => device.id));
if (orphanUploads.length) console.log(`未登记的旧上传目录已保留，待确认回收：${orphanUploads.join('，')}`);

// Pages on a user site with a custom domain serves project sites from that domain too.
// Ask gh for the real address once, persist it, and allow its origin. Best effort only.
export async function detectAppUrl() {
  if (!PUBLISH_REPO || normalizeAppUrl(loadConfig().appUrl)) return;
  try {
    const u = normalizeAppUrl(await run('gh', ['api', `repos/${PUBLISH_REPO}/pages`, '--jq', '.html_url']));
    if (!u || new URL(u).origin === `https://${PUBLISH_REPO.split('/')[0].toLowerCase()}.github.io`) return;
    const cfg = loadConfig();
    cfg.appUrl = u;
    saveConfig(cfg);
    ALLOWED_ORIGINS.add(new URL(u).origin);
    console.log(`检测到自定义域名，手机 App 固定地址：${u}`);
  } catch {}
}

// Notifications follow each real Codex chat, not the single merged Codex entry.
let qaNativeDiscoverySignature = '';
async function watchTargets() {
  const report = process.env.RA_MCP_TEST_ROOT ? [] : null;
  const wins = await listWindows(report);
  if (report) {
    const diagnostic = JSON.stringify(report.map(({app,windows,address,error,timeout}) => ({app,windows,address,error,timeout})));
    if (diagnostic !== qaNativeDiscoverySignature) {
      qaNativeDiscoverySignature = diagnostic;
      console.log('[ra-native-qa] ' + diagnostic);
    }
  }
  const out = wins.filter(win => isWindowAgent(win.app));
  for (const { adapter } of Object.values(AGENT_REGISTRY)) if (adapter.watchTargets)
    out.push(...await adapter.watchTargets());
  return out;
}

const lanIps = () => Object.values(os.networkInterfaces()).flat()
  .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);

server.listen(PORT, HOST, async () => {
  initializeRaCore();
  stopKernelRelay = startKernelRelay({
    deliverPwa(event, eventId) {
      const message = JSON.stringify({ t: 'sessionLibrary', ...sessionLibrarySnapshot(),
        task_event: { event_id: eventId, task_id: event.taskId, app: event.app, name: event.name, state: event.state } });
      for (const connection of sockets.clients) {
        if (connection.pairedDeviceId === event.owner && connection.readyState === 1) connection.send(message);
      }
    },
    async recover() {
      const { recoverKernelTasks } = await import('./integrations/ra-mcp/tasks.mjs');
      return recoverKernelTasks();
    },
    async diagnostic() {
      const { taskCapacityView } = await import('./integrations/ra-mcp/tasks.mjs');
      return writeContinuousShadowDiff(taskCapacityView);
    },
  });
  startNativeWindows(watchTargets);
  attachFusionPresenter();
  const dispatchReady = remoteMcpUrl ? getRemoteMcp().catch(() => console.error('[ra-mcp] startup unavailable')) : undefined;
  fusionRuntime.initialize({ adapterRegistry: AGENT_REGISTRY, dispatchReady });
  connectNativeTaskSignals(codexBackend);
  const dispatchRecovery = startDispatchRecovery(TASK_APPS).catch(() => console.error('[dispatch] startup recovery failed'));
  stopUnknownTaskReceipts = watchUnknownTaskReceipts(dispatchRecovery);
  stopClaudeQueue = startClaudeQueue();
  for (const lifecycle of AGENT_LIFECYCLES) stopDriverLifecycles.push(lifecycle.start?.());
  if (fs.existsSync(path.join(DATA_DIR, 'hub-adapter', 'binding.json'))) {
    getPairedHub().catch(() => console.error('[hub-adapter] startup rejected'));
  } else if (hubUrl.startsWith('ws://')) {
    import('./integrations/ra-mcp/hub-adapter.mjs').then(({ startHubAdapter }) => {
      hubAdapter = startHubAdapter(hubUrl, {
        getAuthorization: async () => remoteMcpUrl ? (await getRemoteMcp()).auth : null,
      });
    }).catch(() => console.error('[hub-adapter] startup rejected'));
  }
  // Optional, local-only integration. An owner-approved policy is required.
  // Normal RA startup exposes no additional service or tools by default.
  if (process.env.RA_CHATGPT_CONFIG) {
    try {
      const { startChatgptBridge } = await import('./integrations/chatgpt/bridge.mjs');
      chatgptBridge = await startChatgptBridge(process.env.RA_CHATGPT_CONFIG);
      console.log('[chatgpt] private Unix socket bridge ready');
    } catch (error) { console.error('[chatgpt] bridge disabled: ' + (error.code || 'policy_or_startup_error')); }
  }
  console.log(`Remote Agent 已启动，端口 ${PORT}`);
  console.log(`数据目录：${DATA_DIR}`);
  console.log(`已配对 ${listDevices().length} 台设备。添加新设备：npm run pair`);
  detectAppUrl();
  startProjectWindowCleanup();
  if (dispatchReady) await dispatchReady;
  startWatcher({
    listWindows: () => [...nativeTargets(), ...(codexBackend.threads.size ? [{ id: 'codex:backend', pageId: 'backend', title: 'Codex', app: 'codex', ws: 'codex-backend', kind: 'api' }] : [])],
    openCdp: async ws => {
      if (ws === 'codex-backend') return { backend: true, close() {} };
      const c = new NativeCdp(ws); await c.connect(); return c;
    },
    readStates: async cdp => cdp.backend ? codexBackend.states().filter(row => !codexBackend.phoneControl(row.thread)) : (await nativeWindow(cdp).read()).states,
  });
  try {
    const wins = await listWindows();
    for (const app of new Set(wins.map(win => win.app))) await AGENT_REGISTRY[app]?.adapter.connectRuntime?.();
    console.log(`已连上 ${wins.length} 个窗口：${wins.map(w => `${w.app}:${w.title}`).join(' | ')}`);
  } catch (e) {
    console.log(`!! ${e.message}`);
  }
  preloadVoice();
  // Warm the file-viewer caches (theme discovery + shiki) after startup so the
  // phone's first file open doesn't pay the one-time scan/init cost.
  setTimeout(() => {
    warmHighlighter();
    for (const e of EDITORS) {
      const port = Number(new URL(e.url || CDP_URL).port);
      themeFor(e.app, { port }).catch(() => {});
    }
  }, 2000);
  const addresses = HOST === '0.0.0.0' || HOST === '::' ? lanIps() : [HOST];
  const urls = addresses.map(host => `http://${host.includes(':') ? '[' + host + ']' : host}:${PORT}/`);
  const [localUrl = ''] = urls;
  for (const url of urls) console.log(`  本地入口：${url}`);
  if (TUNNEL) {
    saveState({ localUrl });
    console.log('正在建立 Cloudflare 公网隧道…');
    startTunnel();
  } else if (localUrl) {
    saveState({ localUrl, ...(!PUBLISH_REPO ? { relayUrl: localUrl } : {}) });
    offerFirstPairing();
  }
});
